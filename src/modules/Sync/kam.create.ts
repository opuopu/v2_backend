import { onOrderTeamGiven } from './kam.teamOwner';
import type { Prisma } from '../../../generated/prisma/client';
import { ancestorsOf, departmentKindOf } from '../../authz/rules';
import { getOrgTree } from '../../authz/orgTree';
import { prisma } from '../../lib/prisma';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import type { WorkNoticeInput } from '../Work/work.notify';
import { normaliseAliasText } from '../TeamAlias/teamAlias.utils';
import { normaliseProfileName } from '../../lib/profileName';
import { ensureProfile, type AutoProfileOptions, type EnsuredProfile } from '../../lib/profileAutoCreate';
import type { PlannedUpdate } from './kam.plan';
import { hashOfRow, type Lookups, type ParsedRow } from './kam.row';
import type { ProjectStatusValue } from './kam.values';
import { formatAmount, projectName } from './project.name';

// The project create and fill-blanks steps of the KAM sync, shared with "Import from KAM" and "Sync from KAM"
// (ADR 0058) so all three write the same rows, events and notices.

/** ADR 0043: a project placed with a team (new row or team filled in) notifies that Operation side; no actor. */
export const newProjectNotice = (teamId: string, name: string): WorkNoticeInput => ({
  type: NOTIFICATION_TYPE.PROJECT_TEAM_CHANGED,
  to: ['OPERATION'],
  fromSide: null,
  actorId: null,
  popup: true,
  extra: { toTeamId: teamId, message: `New project assigned: ${name}` },
});

/**
 * Employees, Delivered By mappings and team names, loaded once per run. `profiles` is filled by the caller.
 * Delivered By is always an Operation team: a Sales or BDT team never matches, by mapping or by name.
 */
export const loadLookups = async (): Promise<Lookups> => {
  const tree = await getOrgTree();
  const [users, aliases, units] = await Promise.all([
    prisma.user.findMany({
      where: { deletedAt: null, accountStatus: 'ACTIVE' },
      select: { id: true, employeeId: true },
    }),
    prisma.teamAlias.findMany({ select: { text: true, teamId: true } }),
    prisma.orgUnit.findMany({ where: { type: 'TEAM', isActive: true }, select: { id: true, name: true } }),
  ]);
  const isOperation = (teamId: string) => departmentKindOf(tree, teamId) === 'OPERATION';
  const teamNames = new Map<string, { teamId: string; serviceLineId: string | null } | 'AMBIGUOUS'>();
  for (const u of units) {
    const node = tree.get(u.id);
    if (!node || node.type !== 'TEAM' || !node.isActive || !u.name || !isOperation(u.id)) continue;
    const key = normaliseAliasText(u.name);
    teamNames.set(
      key,
      teamNames.has(key) ? 'AMBIGUOUS' : { teamId: u.id, serviceLineId: ancestorsOf(tree, u.id).find((n) => n.type === 'SERVICE_LINE')?.id ?? null },
    );
  }
  return {
    employees: new Map(users.map((u) => [u.employeeId.trim().toLowerCase(), u.id])),
    aliases: new Map(
      aliases.filter((a) => isOperation(a.teamId)).map((a) => [
        a.text,
        {
          teamId: a.teamId,
          serviceLineId: ancestorsOf(tree, a.teamId).find((n) => n.type === 'SERVICE_LINE')?.id ?? null,
        },
      ]),
    ),
    teamNames,
    profiles: new Map(),
  };
};

/**
 * ADR 0048: every name and alias of an active profile, the current name per profile for project names, and the
 * keys held by inactive profiles (never linked, never created again).
 */
export type ProfileLookups = { byKey: Map<string, string>; nameById: Map<string, string>; inactiveKeys: Set<string> };

export const loadProfiles = async (db: Prisma.TransactionClient): Promise<ProfileLookups> => {
  const rows = await db.profileName.findMany({ select: { key: true, profileId: true, profile: { select: { name: true, isActive: true } } } });
  const out: ProfileLookups = { byKey: new Map(), nameById: new Map(), inactiveKeys: new Set() };
  for (const r of rows) {
    if (!r.profile.isActive) {
      out.inactiveKeys.add(r.key);
      continue;
    }
    out.byKey.set(r.key, r.profileId);
    out.nameById.set(r.profileId, r.profile.name);
  }
  return out;
};

/** ADR 0127: ensureProfile for one sheet name, keeping the run's lookups current. */
export const ensureKnownProfile = async (db: Prisma.TransactionClient, name: string, lk: ProfileLookups, opts: AutoProfileOptions): Promise<EnsuredProfile> => {
  const key = normaliseProfileName(name);
  if (lk.inactiveKeys.has(key)) return { status: 'hidden' };
  const id = lk.byKey.get(key);
  if (id) return { status: 'existing', profileId: id, name: lk.nameById.get(id) ?? name };
  const got = await ensureProfile(db, name, opts);
  if (got.status === 'hidden') lk.inactiveKeys.add(key);
  else {
    lk.byKey.set(key, got.profileId);
    lk.nameById.set(got.profileId, got.name);
  }
  return got;
};

/** ADR 0048: a linked project shows the portal profile name; an unlinked one the sheet text. */
export const shownProfile = (lk: ProfileLookups) => (profileId: string | null | undefined, sheetName: string) =>
  (profileId && lk.nameById.get(profileId)) || sheetName;

/** The project row a KAM create writes (origin KAM by default). `orderNumber` is already cleared when taken. */
export const kamProjectData = (input: {
  row: ParsedRow;
  status: ProjectStatusValue;
  sheetRow: number;
  sourceId: string;
  name: string;
  orderNumber: string | null;
  now: Date;
}): Prisma.ProjectUncheckedCreateInput => {
  const r = input.row;
  return {
    orderNumber: input.orderNumber,
    projectKey: r.projectKey,
    name: input.name,
    totalValueCents: r.totalValueCents,
    sourceId: input.sourceId,
    sheetRow: input.sheetRow,
    rowHash: hashOfRow(r),
    salesPersonId: r.salesPersonId,
    salesEmployeeId: r.salesEmployeeId,
    salesTeamText: r.salesTeamText,
    orderDate: r.orderDate,
    profileName: r.profileName,
    profileId: r.profileId,
    clientUserId: r.clientUserId,
    orderLink: r.orderLink,
    instructionUrl: r.instructionUrl,
    category: r.category,
    deliveredBy: r.deliveredBy,
    teamId: r.team?.teamId ?? null,
    serviceLineId: r.team?.serviceLineId ?? null,
    status: input.status,
    valueCents: r.valueCents,
    deadlineAt: r.deadlineAt,
    lastSyncedAt: input.now,
    workActivityAt: input.now,
  };
};

export type FillOutcome = {
  /** The team the project was just placed with, for the notice and the project group. */
  teamFilled: string | null;
  teamName: string | null;
  /** The project's name after the update. */
  name: string;
  /** Project fields that got a value (status not included). */
  filled: string[];
};

/**
 * One planned update: blank fields, the amount, the team, and (only when the plan says so) the status. Writes the
 * same events as the sync always has and bumps workActivityAt only for a status, amount or team change.
 */
export const applyUpdate = async (
  tx: Prisma.TransactionClient,
  u: PlannedUpdate,
  now: Date,
  shown: (profileId: string | null | undefined, sheetName: string) => string,
): Promise<FillOutcome> => {
  const p = u.existing;
  const data: Prisma.ProjectUncheckedUpdateInput = { ...u.fill, lastSyncedAt: now };
  if (u.fill.orderNumber) {
    const clash = await tx.project.findFirst({ where: { orderNumber: u.fill.orderNumber }, select: { id: true } });
    if (clash) delete data.orderNumber;
  }
  const filled = Object.keys(u.fill).filter((k) => k in data && k !== 'lastSyncedAt');
  let active = false;
  const linkedProfile = (u.fill.profileId as string | undefined) ?? p.profileId;
  if (u.fill.profileId) data.name = projectName(p.clientUserId, shown(linkedProfile, p.profileName), p.totalValueCents);
  // ADR 0158: the current order's status the portal has not written to the sheet yet is kept.
  const pending = u.status ? await tx.order.count({ where: { projectId: p.id, kamStatusPending: true, currentFor: { some: { id: p.id } } } }) : 0;
  if (u.status && !pending) {
    data.status = u.status;
    await tx.workEvent.create({ data: { projectId: p.id, type: 'KAM_STATUS', meta: { from: p.status, to: u.status }, createdAt: now } });
    active = true;
  }
  if (u.totalValueCents !== null) {
    const amount = formatAmount(u.totalValueCents);
    data.totalValueCents = u.totalValueCents;
    data.name = projectName(p.clientUserId, shown(linkedProfile, p.profileName), u.totalValueCents);
    // ADR 0083: a changed amount keeps the old one in the event.
    const meta = p.totalValueCents === null ? { amount } : { amount, from: formatAmount(p.totalValueCents) };
    await tx.workEvent.create({ data: { projectId: p.id, type: 'AMOUNT_ADDED', meta, createdAt: now } });
    filled.push('totalValueCents');
    active = true;
  }
  let name = data.name as string | undefined;
  let teamFilled: string | null = null;
  let teamName: string | null = null;
  if (u.team) {
    const unit = await tx.orgUnit.findUnique({ where: { id: u.team.teamId }, select: { name: true } });
    data.teamId = u.team.teamId;
    data.serviceLineId = u.team.serviceLineId;
    data.deliveredBy = p.deliveredBy ?? u.team.deliveredBy;
    // ADR 0142: the main team is never also an extra team of the same project.
    await tx.projectExtraTeam.deleteMany({ where: { projectId: p.id, teamId: u.team.teamId } });
    await tx.workEvent.create({
      data: { projectId: p.id, type: 'TEAM_ASSIGNED', meta: { teamId: u.team.teamId, teamName: unit?.name ?? '' }, createdAt: now },
    });
    name ??= p.name;
    teamFilled = u.team.teamId;
    teamName = unit?.name ?? '';
    filled.push('teamId');
    active = true;
  }
  if (active) data.workActivityAt = now;
  await tx.project.update({ where: { id: p.id }, data });
  // ADR 0158: the team read from the sheet is a team given to the thread's orders.
  if (teamFilled) for (const o of await tx.order.findMany({ where: { projectId: p.id }, select: { id: true } })) await onOrderTeamGiven(tx, o.id, now);
  return { teamFilled, teamName, name: name ?? p.name, filled };
};
