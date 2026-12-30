import type { Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import { isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { queueFanout, REALTIME_EVENT } from '../Notification/notification.fanout';
import { notify } from '../Notification/notification.service';
import { canAssignInTeam, groupedMembers, NOT_YOUR_TEAM, opsTeam, projectOpsTeams, usableTeams, type TeamRef } from './work.assign';

// T-293 / ADR 0060 §6.4: a helper is another member of the project's Ops team who may see and post in one project.
// The Ops Lead of that team (the same people who assign its orders: the team's Head, a Head or Manager above it, or
// Super Admin) adds and removes helpers. Removing deletes the row; the audit log and the thread line keep the history.
// Visibility does not change here (T-294).

type Tx = Prisma.TransactionClient;

export const PROJECT_NOT_FOUND = 'Project not found';
export const HELPER_NOT_ALLOWED = "Only the Ops Lead of this project's team can change its helpers.";
export const HELPER_NO_TEAM = 'This project has no Ops team yet.';
export const HELPER_NOT_IN_TEAM = "Pick someone from this project's team.";
export const ALREADY_HELPER = 'Already a helper on this project.';
export const NOT_A_HELPER = 'Not a helper on this project.';

const projectSelect = {
  id: true,
  name: true,
  clientUserId: true,
  teamId: true,
  currentOrder: { select: { id: true, deliveredByTeamId: true } },
  // ADR 0142: the Leader of an extra Operation team adds and removes helpers of their own team.
  extraTeams: { orderBy: { createdAt: 'asc' }, select: { teamId: true } },
} as const;
type ProjectRow = Prisma.ProjectGetPayload<{ select: typeof projectSelect }>;

const loadProject = async (db: Tx | typeof prisma, projectId: string): Promise<ProjectRow> => {
  const p = await db.project.findUnique({ where: { id: projectId }, select: projectSelect });
  if (!p) throw new AppError(404, PROJECT_NOT_FOUND);
  return p;
};

/** The project's Ops team: its current order's team (Delivered By), else the project's team (as opsTeamOf in ticket.owner.ts). */
export const projectOpsTeamOf = (p: Pick<ProjectRow, 'teamId' | 'currentOrder'>): string | null => p.currentOrder?.deliveredByTeamId ?? p.teamId ?? null;

/** Every Operation team of the project, main first (ADR 0142). */
const helperTeams = (tree: OrgTree, p: ProjectRow): TeamRef[] => projectOpsTeams(tree, projectOpsTeamOf(p), p.extraTeams.map((t) => t.teamId));

/**
 * Checked on the server for every helper action. Returns the project teams the caller may use, main first: Super
 * Admin all, an Operation Manager the teams under their line(s), a Team Leader (main or extra) their own team.
 */
const requireHelperLead = async (actor: Actor, tree: OrgTree, p: ProjectRow): Promise<TeamRef[]> => {
  const teamId = projectOpsTeamOf(p);
  if (!isWriter(actor)) throw new AppError(403, HELPER_NOT_ALLOWED);
  if (!opsTeam(tree, teamId)) {
    if (actor.systemRole === 'SUPER_ADMIN') throw new AppError(409, HELPER_NO_TEAM);
    throw new AppError(403, HELPER_NOT_ALLOWED);
  }
  const mine = await usableTeams(helperTeams(tree, p), (t) => canAssignInTeam(actor, tree, t));
  if (mine.length === 0) throw new AppError(403, HELPER_NOT_ALLOWED);
  return mine;
};

/** ADR 0142: a Leader who may not use the main team removes only the helpers of their own team(s). */
const requireOwnHelper = async (db: Tx, teams: TeamRef[], userId: string): Promise<void> => {
  if (teams.some((t) => t.main)) return;
  const inTeam = await db.membership.findFirst({ where: { unitId: { in: teams.map((t) => t.teamId) }, userId }, select: { id: true } });
  if (!inTeam) throw new AppError(403, HELPER_NOT_ALLOWED);
};

const nameOf = async (db: Tx, id: string) => (await db.user.findUnique({ where: { id }, select: { fullName: true } }))?.fullName ?? 'Someone';

// ───────────────────────── List ─────────────────────────

/** The helpers of a project and the team members who could be added, grouped by team (main first). */
export const listHelpers = async (actor: Actor, tree: OrgTree, projectId: string) => {
  const p = await loadProject(prisma, projectId);
  const teams = await requireHelperLead(actor, tree, p);
  const [rows, groups, names] = await Promise.all([
    prisma.projectHelper.findMany({ where: { projectId }, orderBy: { createdAt: 'asc' }, select: { userId: true, createdAt: true, user: { select: { fullName: true } }, addedBy: { select: { fullName: true } } } }),
    groupedMembers(prisma, teams),
    prisma.orgUnit.findMany({ where: { id: { in: teams.map((t) => t.teamId) } }, select: { id: true, name: true } }),
  ]);
  const helperIds = new Set(rows.map((r) => r.userId));
  const nameOf = new Map(names.map((n) => [n.id, n.name]));
  const teamGroups = groups.map((g) => {
    const teamName = nameOf.get(g.teamId) ?? null;
    return { teamId: g.teamId, teamName, main: g.main, heading: g.main ? `${teamName ?? 'Main team'} (main)` : (teamName ?? 'Team'), members: g.members.filter((m) => !helperIds.has(m.id)).map((m) => ({ id: m.id, name: m.fullName })) };
  });
  return {
    projectId,
    teamId: teams[0].teamId,
    helpers: rows.map((r) => ({ userId: r.userId, name: r.user.fullName, addedBy: r.addedBy.fullName, addedAt: r.createdAt })),
    groups: teamGroups,
    members: teamGroups.flatMap((g) => g.members),
  };
};

// ───────────────────────── Add and remove ─────────────────────────

export const addHelperBodySchema = z.object({ userId: z.string().uuid() }).strict();

const publishAfterCommit = async (projectId: string, sends: { publish: () => Promise<void> }[], userIds: string[], event: Record<string, unknown>) => {
  for (const s of sends) {
    try {
      await s.publish();
    } catch (err) {
      console.error('Sending the helper notice failed', projectId, (err as Error).message);
    }
  }
  try {
    await queueFanout({ userIds, event });
  } catch (err) {
    console.error('Queueing assignment.changed failed', projectId, (err as Error).message);
  }
};

export const addHelper = async (actor: Actor, tree: OrgTree, projectId: string, userId: string, now: Date = new Date()) => {
  await requireHelperLead(actor, tree, await loadProject(prisma, projectId));

  const out = await prisma.$transaction(async (tx) => {
    // Checked again inside the transaction, on the project as it is now.
    const p = await loadProject(tx, projectId);
    const teams = await requireHelperLead(actor, tree, p);
    const hit = (await groupedMembers(tx, teams)).find((g) => g.members.some((m) => m.id === userId));
    const who = hit?.members.find((m) => m.id === userId);
    if (!hit || !who) {
      // ADR 0142: a person of another team of the project, one the caller does not lead: 403. Anyone else: 422.
      const others = helperTeams(tree, p).filter((t) => !teams.some((u) => u.teamId === t.teamId));
      const inOther = others.length ? await tx.membership.findFirst({ where: { userId, unitId: { in: others.map((t) => t.teamId) }, user: { accountStatus: 'ACTIVE', deletedAt: null } }, select: { id: true } }) : null;
      throw inOther ? new AppError(403, NOT_YOUR_TEAM) : new AppError(422, HELPER_NOT_IN_TEAM);
    }
    const teamId = hit.teamId;
    const created = await tx.projectHelper.createMany({ data: [{ projectId, userId, addedById: actor.id, createdAt: now }], skipDuplicates: true });
    if (created.count !== 1) throw new AppError(409, ALREADY_HELPER);

    const byName = await nameOf(tx, actor.id);
    const line = `${who.fullName} added as helper by ${byName}`;
    await tx.workEvent.create({
      data: { projectId, type: 'HELPER_ADDED', actorId: actor.id, meta: { side: 'OPERATION', userId, name: who.fullName, byName, line } as Prisma.InputJsonValue, createdAt: now },
    });
    await writeAudit(tx, { entity: 'PROJECT_HELPER', entityId: projectId, action: 'HELPER_ADD', actorId: actor.id, changes: { userId: [null, userId] }, meta: { projectId, teamId, name: who.fullName } });

    // v4 UI wording, Notifications: "Added as helper" to the helper; never the actor.
    const sends: { publish: () => Promise<void> }[] = [];
    if (userId !== actor.id) {
      const client = p.clientUserId;
      const text = `${byName} added you as helper on ${client}`;
      const payload = { projectId, projectName: p.name, clientName: client, byId: actor.id, actorName: byName, text, popup: true, time: now.toISOString() };
      const notice = { title: `Helper on ${client}`, body: text, tag: `helper-${projectId}`, url: `/my-work?project=${projectId}`, type: NOTIFICATION_TYPE.HELPER_ADDED };
      sends.push(await notify(tx, [userId], NOTIFICATION_TYPE.HELPER_ADDED, payload, { push: { userIds: [userId], notice } }));
    }
    return { who, sends, orderId: p.currentOrder?.id ?? null };
  });

  // After the commit: the notice, then assignment.changed with ids only.
  await publishAfterCommit(projectId, out.sends, [userId, actor.id], { type: REALTIME_EVENT.ASSIGNMENT_CHANGED, projectId, orderId: out.orderId, helperId: userId, change: 'HELPER_ADDED' });
  return { projectId, helper: { userId, name: out.who.fullName }, message: `${out.who.fullName} can now see this project.` };
};

export const removeHelper = async (actor: Actor, tree: OrgTree, projectId: string, userId: string, now: Date = new Date()) => {
  await requireHelperLead(actor, tree, await loadProject(prisma, projectId));

  const out = await prisma.$transaction(async (tx) => {
    const p = await loadProject(tx, projectId);
    const teams = await requireHelperLead(actor, tree, p);
    await requireOwnHelper(tx, teams, userId);
    const teamId = teams[0].teamId;
    const { count } = await tx.projectHelper.deleteMany({ where: { projectId, userId } });
    if (count !== 1) throw new AppError(404, NOT_A_HELPER);
    const [name, byName] = await Promise.all([nameOf(tx, userId), nameOf(tx, actor.id)]);
    const line = `${name} removed as helper by ${byName}`;
    await tx.workEvent.create({
      data: { projectId, type: 'HELPER_REMOVED', actorId: actor.id, meta: { side: 'OPERATION', userId, name, byName, line } as Prisma.InputJsonValue, createdAt: now },
    });
    await writeAudit(tx, { entity: 'PROJECT_HELPER', entityId: projectId, action: 'HELPER_REMOVE', actorId: actor.id, changes: { userId: [userId, null] }, meta: { projectId, teamId, name } });
    return { name, orderId: p.currentOrder?.id ?? null };
  });

  await publishAfterCommit(projectId, [], [userId, actor.id], { type: REALTIME_EVENT.ASSIGNMENT_CHANGED, projectId, orderId: out.orderId, helperId: userId, change: 'HELPER_REMOVED' });
  return { projectId, userId, message: `${out.name} removed as helper.` };
};

// ───────────────────────── Route handlers ─────────────────────────

const uuid = z.string().uuid();
const idOf = (raw: unknown, notFound: string): string => {
  const id = uuid.safeParse(raw);
  if (!id.success) throw new AppError(404, notFound);
  return id.data;
};
const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

/** GET /work/projects/:id/helpers */
export const listHelpersHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const data = await listHelpers(actor, tree, idOf(req.params.id, PROJECT_NOT_FOUND));
  sendResponse(res, { statusCode: 200, success: true, message: 'Helpers', data });
});

/** POST /work/projects/:id/helpers */
export const addHelperHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const projectId = idOf(req.params.id, PROJECT_NOT_FOUND);
  const { userId } = addHelperBodySchema.parse(req.body);
  const data = await addHelper(actor, tree, projectId, userId);
  sendResponse(res, { statusCode: 201, success: true, message: data.message, data });
});

/** DELETE /work/projects/:id/helpers/:userId */
export const removeHelperHandler = catchAsync(async (req: Request, res) => {
  const { actor, tree } = caller(req);
  const data = await removeHelper(actor, tree, idOf(req.params.id, PROJECT_NOT_FOUND), idOf(req.params.userId, NOT_A_HELPER));
  sendResponse(res, { statusCode: 200, success: true, message: data.message, data });
});
