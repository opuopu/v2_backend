import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import { ensureProfile } from '../../lib/profileAutoCreate';
import { holdIfPlainMember, PROFILE_HIDDEN, salesTeamForNewProfile } from './work.kamImport';
import { departmentKindOf, isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { holdersOf, namedProfilesWhere, PROFILE_NOT_HELD } from './work.holding';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { stripTags } from '../../lib/sanitize';
import { queueFanout } from '../Notification/notification.fanout';
import { syncProjectGroupSafely } from '../Conversation/projectGroup';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { SYNC_LOCK_KEY } from '../Sync/kam.sync';
import { projectKeyOf, projectName } from '../Sync/project.name';
import { checkFiles, logEvent, post } from './work.actions';
import { projectWhere, workScope } from './work.access';
import { MIN_TEXT, tabOf } from './work.constant';
import { recomputeCurrentOrder } from './work.orderSync';
import { postBodySchema } from './work.validation';

// ADR 0040: Sales creates maintenance projects by hand. Identity is the KAM rule (Client User ID + Profile,
// trimmed, case-insensitive), checked again under the KAM sync's advisory lock so nobody creates it twice.

const SALES_ONLY = 'Only Sales can add a maintenance project';
export const NOT_HELD_ADD = 'You do not hold this profile. Take the profile to add a project.';
export const NO_OWN_TEAM = 'Your own Sales team could not be found. Pick an existing profile.';
export const NO_TEAM_PROFILE = 'This profile is in the portal with no Sales team yet. Ask BDT to set its team.';
export const START_SHIFT = 'Start your shift first, then add the new profile.';
const NOT_OWN = 'Pick one of your own profiles';

/** The order key of a hand-made maintenance order (no Order Number): unique per project and day. */
export const maintenanceOrderKey = (at: Date) => `maintenance|${at.toISOString().slice(0, 10)}`;

export const maintenanceBodySchema = z
  .object({
    clientUserId: z.string().trim().min(1, 'Enter the Client User ID').max(200),
    profileId: z.string().uuid('Pick a profile').optional(),
    /** ADR 0127: a profile name the portal does not have; it is made with the project. */
    newProfileName: z.string().trim().min(1, 'Pick a profile').max(200).optional(),
    teamId: z.string().uuid('Pick an Operation team'),
    body: postBodySchema.shape.body,
    attachments: postBodySchema.shape.attachments,
    /** Whole dollars; empty means not known yet. */
    totalValue: z.number().nonnegative().max(100_000_000).nullable().optional(),
  })
  .strict()
  .refine((b) => !!b.profileId !== !!b.newProfileName, { message: 'Pick a profile', path: ['profileId'] });
export type MaintenanceBody = z.infer<typeof maintenanceBodySchema>;

export const lookupQuerySchema = z.object({
  clientUserId: z.string().trim().max(200).optional().default(''),
  profileId: z.string().uuid().optional(),
});

// ADR 0126: the Super Admin adds orders the way Sales does, on any active profile with a Sales team. Viewers never do.
const isAdminAdder = (actor: Actor, scope: ReturnType<typeof workScope>) => scope.superAdmin && isWriter(actor);

const requireSales = (actor: Actor, tree: OrgTree) => {
  const scope = workScope(actor, tree);
  if (scope.salesTeams.size === 0 && !isAdminAdder(actor, scope)) throw new AppError(403, SALES_ONLY);
  return scope;
};

/** The caller's profiles (a Leader's or Manager's teams; for a plain member the ones they hold now) and the Operation teams. */
export const options = async (actor: Actor, tree: OrgTree) => {
  const scope = requireSales(actor, tree);
  const opsTeamIds = [...tree.values()].filter((u) => u.type === 'TEAM' && u.isActive && departmentKindOf(tree, u.id) === 'OPERATION').map((u) => u.id);
  const admin = isAdminAdder(actor, scope);
  const [rows, teams] = await Promise.all([
    prisma.profile.findMany({
      where: { isActive: true, ...(admin ? { salesTeamId: { not: null } } : namedProfilesWhere(scope)) },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, salesTeamId: true },
    }),
    prisma.orgUnit.findMany({ where: { id: { in: opsTeamIds } }, orderBy: { name: 'asc' }, select: { id: true, name: true } }),
  ]);
  if (!admin) {
    // ADR 0127: a new profile typed in the form goes to this team.
    const teamId = await salesTeamForNewProfile(prisma, actor, tree);
    const newProfile = { allowed: !!teamId, teamName: teamId ? (tree.get(teamId)?.name ?? null) : null };
    return { profiles: rows.map((p) => ({ id: p.id, name: p.name })), teams, newProfile };
  }
  // The Super Admin picks from every Sales profile, so the label also names the Sales team and who holds it now.
  const holders = await holdersOf(rows.map((p) => p.id));
  const profiles = rows.map((p) => {
    const team = p.salesTeamId ? tree.get(p.salesTeamId)?.name : undefined;
    const holder = holders.get(p.id)?.name;
    return { id: p.id, name: p.name, label: [p.name, team, holder ?? 'No holder'].filter(Boolean).join(' · ') };
  });
  return { profiles, teams, newProfile: { allowed: true, teamName: null } };
};

const loadProfile = async (actor: Actor, scope: ReturnType<typeof workScope>, profileId: string) => {
  const profile = await prisma.profile.findUnique({ where: { id: profileId }, select: { id: true, name: true, salesTeamId: true, isActive: true } });
  const allowed = !!profile?.salesTeamId && (scope.salesTeams.has(profile.salesTeamId) || isAdminAdder(actor, scope));
  if (!profile || !profile.isActive || !allowed) throw new AppError(403, NOT_OWN);
  return profile;
};

/** A Sales member works only on a profile they hold now. ADR 0102 §8: the refusal names neither the profile nor its holder. */
const requireHeld = async (actor: Actor, scope: ReturnType<typeof workScope>, profile: { id: string; salesTeamId: string | null }) => {
  if (!profile.salesTeamId || !scope.salesMemberTeams.has(profile.salesTeamId)) return;
  if ((await holdersOf([profile.id])).get(profile.id)?.id !== actor.id) throw new AppError(403, NOT_HELD_ADD, '', PROFILE_NOT_HELD);
};

const existingByKey = async (key: string) => {
  const p = await prisma.project.findFirst({ where: { projectKey: key }, orderBy: { createdAt: 'asc' }, select: { id: true, name: true, status: true } });
  return p ? { id: p.id, name: p.name, tab: tabOf(p.status) } : null;
};

/** Matching projects the caller can see (any status), and the exact Client User ID + Profile match if any. */
export const lookup = async (actor: Actor, tree: OrgTree, q: z.infer<typeof lookupQuerySchema>) => {
  const scope = requireSales(actor, tree);
  const text = q.clientUserId;
  const matches = text
    ? await prisma.project.findMany({
        where: { AND: [projectWhere(scope), { clientUserId: { contains: text, mode: 'insensitive' } }] },
        orderBy: [{ workActivityAt: { sort: 'desc', nulls: 'last' } }],
        take: 8,
        select: { id: true, name: true, status: true },
      })
    : [];
  let existing = null;
  if (text && q.profileId) {
    const profile = await loadProfile(actor, scope, q.profileId);
    await requireHeld(actor, scope, profile);
    existing = await existingByKey(projectKeyOf(text, profile.name));
  }
  return { matches: matches.map((p) => ({ id: p.id, name: p.name, tab: tabOf(p.status) })), existing };
};

/**
 * ADR 0127: the profile for a name typed in the form. A name the portal has (any spelling, or an old name) is that
 * profile, checked as if it had been picked; a hidden one is refused. A new one goes to the Sales person's own team
 * (the Super Admin's: no team) and a plain member holds it at once, so they can write the first message.
 */
const newProfileFor = async (
  tx: Prisma.TransactionClient,
  actor: Actor,
  tree: OrgTree,
  scope: ReturnType<typeof workScope>,
  name: string,
  salesTeamId: string | null,
  now: Date,
) => {
  const got = await ensureProfile(tx, name, { salesTeamId, actorId: actor.id, source: 'manual' });
  if (got.status === 'hidden') throw new AppError(422, PROFILE_HIDDEN);
  const profile = await tx.profile.findUniqueOrThrow({ where: { id: got.profileId }, select: { id: true, name: true, salesTeamId: true } });
  if (got.status === 'existing') {
    const admin = isAdminAdder(actor, scope);
    if (!profile.salesTeamId && !admin) throw new AppError(403, NO_TEAM_PROFILE);
    if (profile.salesTeamId && !admin && !scope.salesTeams.has(profile.salesTeamId)) throw new AppError(403, NOT_OWN);
    await requireHeld(actor, scope, profile);
    return profile;
  }
  if (profile.salesTeamId && scope.salesMemberTeams.has(profile.salesTeamId) && !(await holdIfPlainMember(tx, actor, tree, profile.id, now))) {
    throw new AppError(409, START_SHIFT);
  }
  return profile;
};

/** Creates the Maintenance project, then posts the first message as a client message from the creator. */
export const create = async (actor: Actor, tree: OrgTree, body: MaintenanceBody) => {
  const scope = requireSales(actor, tree);
  const picked = body.profileId ? await loadProfile(actor, scope, body.profileId) : null;
  // ADR 0060 / 0071: a Sales member writes only on a profile they hold. Check before anything is created, so a refused
  // first message never leaves a project behind without it.
  if (picked) await requireHeld(actor, scope, picked);
  const admin = isAdminAdder(actor, scope);
  const newTeamId = picked || admin ? null : await salesTeamForNewProfile(prisma, actor, tree);
  if (!picked && !admin && !newTeamId) throw new AppError(400, NO_OWN_TEAM);
  const team = tree.get(body.teamId);
  if (!team || team.type !== 'TEAM' || !team.isActive || departmentKindOf(tree, team.id) !== 'OPERATION') throw new AppError(400, 'Pick an Operation team');
  const parent = team.parentId ? tree.get(team.parentId) : undefined;
  const serviceLineId = parent?.type === 'SERVICE_LINE' ? parent.id : null;
  const teamName = (await prisma.orgUnit.findUniqueOrThrow({ where: { id: team.id }, select: { name: true } })).name;

  // The first message must be valid before anything is created.
  const text = stripTags(body.body).trim();
  if (text.length < MIN_TEXT && body.attachments.length === 0) throw new AppError(400, 'Write the first message (at least 3 characters) or attach a file');
  checkFiles(actor, body.attachments);

  const clientUserId = body.clientUserId.trim();
  const cents = body.totalValue === null || body.totalValue === undefined ? null : BigInt(Math.round(body.totalValue * 100));
  const now = new Date();

  const projectId = await prisma.$transaction(async (tx) => {
    // Same lock as the KAM sync: a sync run and another person wait their turn.
    await tx.$executeRaw`select pg_advisory_xact_lock(${SYNC_LOCK_KEY})`;
    const profile = picked ?? (await newProfileFor(tx, actor, tree, scope, body.newProfileName as string, newTeamId, now));
    const key = projectKeyOf(clientUserId, profile.name);
    const clash = await tx.project.findFirst({ where: { projectKey: key }, select: { id: true } });
    if (clash) throw new AppError(409, 'This project already exists');
    const p = await tx.project.create({
      data: {
        projectKey: key,
        name: projectName(clientUserId, profile.name, cents),
        totalValueCents: cents,
        sourceId: null,
        origin: 'PORTAL',
        createdById: actor.id,
        rowHash: '',
        profileName: profile.name,
        profileId: profile.id,
        clientUserId,
        deliveredBy: teamName,
        teamId: team.id,
        serviceLineId,
        status: 'MAINTENANCE',
        lastSyncedAt: now,
        workActivityAt: now,
      },
      select: { id: true },
    });
    // ADR 0040 "afterwards behaves like any other" under ADR 0060: Operation work is per order, so the project gets one
    // To do order for the chosen team. The team's Lead sees it as new and unassigned and assigns it like a KAM order.
    await tx.order.create({
      data: {
        projectId: p.id,
        orderKey: maintenanceOrderKey(now),
        orderNumber: null,
        startDate: now,
        valueCents: cents,
        deliveredBy: teamName,
        deliveredByTeamId: team.id,
        kamStatus: 'MAINTENANCE',
        opsStage: 'TODO',
      },
      select: { id: true },
    });
    await recomputeCurrentOrder(tx, p.id);
    await logEvent(tx, { projectId: p.id, type: 'PROJECT_CREATED', actorId: actor.id, side: 'SALES' }, now);
    return p.id;
  });

  await post(actor, tree, projectId, { kind: 'CLIENT_MESSAGE', body: text, readyToShare: false, attachments: body.attachments }, { noticeType: NOTIFICATION_TYPE.MAINTENANCE_PROJECT_CREATED });
  await syncProjectGroupSafely(projectId);
  const members = await prisma.membership.findMany({ where: { unitId: team.id }, select: { userId: true } });
  await queueFanout({ userIds: members.map((m) => m.userId), event: { type: 'projects_changed', teamId: team.id } });
  return { projectId };
};

export { SALES_ONLY };
