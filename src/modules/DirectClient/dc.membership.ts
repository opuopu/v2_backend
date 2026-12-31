import type { Prisma } from '../../../generated/prisma/client';
import { memberUsesChats } from './dc.access';
import { dropContactGrants } from './dc.contact-access';
import { writeLinks } from './dc.links';

// ADR 0140 §6: who joins a client's chat automatically when its routing changes.

export type DcSide = 'OPERATION' | 'SALES';
export type DcMemberSource = 'AUTO' | 'MANUAL';
export type DcMemberReason = 'OPS_MANAGER' | 'TEAM_LEADER' | 'SALES_LEADER' | 'TEAM_MEMBER' | 'OTHER_TEAM' | 'SALES_MEMBER';

export type DcRouting = { opsManagerId: string | null; teamId: string | null; salesTeamId: string | null };
export type DcActiveMember = { userId: string; side: DcSide; source: DcMemberSource; reason: DcMemberReason };

/** People the new routing brings, already limited to those who use chats. */
export type DcRoutingPeople = { opsManager: string | null; teamLeaders: string[]; salesLeaders: string[] };

export type DcMemberAdd = { userId: string; side: DcSide; source: 'AUTO'; reason: 'OPS_MANAGER' | 'TEAM_LEADER' | 'SALES_LEADER' };
export type DcRoutingDiff = { changed: (keyof DcRouting)[]; end: string[]; add: DcMemberAdd[] };

const FIELD_OF: Record<DcMemberAdd['reason'], keyof DcRouting> = { OPS_MANAGER: 'opsManagerId', TEAM_LEADER: 'teamId', SALES_LEADER: 'salesTeamId' };
const SIDE_OF: Record<DcMemberAdd['reason'], DcSide> = { OPS_MANAGER: 'OPERATION', TEAM_LEADER: 'OPERATION', SALES_LEADER: 'SALES' };

/** Which active rows a change of this field ends: its AUTO rows, and on a team change the hand-picked rows of that team. */
const endsWith = (m: DcActiveMember, changed: Set<keyof DcRouting>, before: DcRouting): boolean =>
  (changed.has('opsManagerId') && m.source === 'AUTO' && m.reason === 'OPS_MANAGER') ||
  (changed.has('teamId') && ((m.source === 'AUTO' && m.reason === 'TEAM_LEADER') || (!!before.teamId && m.reason === 'TEAM_MEMBER'))) ||
  (changed.has('salesTeamId') && ((m.source === 'AUTO' && m.reason === 'SALES_LEADER') || (!!before.salesTeamId && m.reason === 'SALES_MEMBER')));

/**
 * Pure: the member changes for a routing change. `people` is for the routing after the change (all three fields).
 * Someone the change would end but whom the new routing still brings keeps their row (with the new reason). An Ops
 * Manager who is also the team's Head is one row; the first reason in the order OPS_MANAGER, TEAM_LEADER, SALES_LEADER wins.
 */
export const routingDiff = (before: DcRouting, after: DcRouting, active: DcActiveMember[], people: DcRoutingPeople): DcRoutingDiff => {
  const changed = (Object.keys(FIELD_OF).map((r) => FIELD_OF[r as DcMemberAdd['reason']]) as (keyof DcRouting)[]).filter((f) => before[f] !== after[f]);
  const changedSet = new Set(changed);
  if (!changed.length) return { changed, end: [], add: [] };

  const wanted = new Map<string, DcMemberAdd>();
  const want = (userId: string | null, reason: DcMemberAdd['reason']) => {
    if (userId && !wanted.has(userId)) wanted.set(userId, { userId, side: SIDE_OF[reason], source: 'AUTO', reason });
  };
  if (after.opsManagerId) want(people.opsManager, 'OPS_MANAGER');
  if (after.teamId) for (const u of people.teamLeaders) want(u, 'TEAM_LEADER');
  if (after.salesTeamId) for (const u of people.salesLeaders) want(u, 'SALES_LEADER');

  const activeBy = new Map(active.map((m) => [m.userId, m]));
  const candidates = new Set(active.filter((m) => endsWith(m, changedSet, before)).map((m) => m.userId));
  const end = [...candidates].filter((u) => !wanted.has(u));

  const add: DcMemberAdd[] = [];
  for (const w of wanted.values()) {
    const cur = activeBy.get(w.userId);
    // Only the changed fields bring people (an unchanged field's people are already in, or were taken out by hand).
    if (!changedSet.has(FIELD_OF[w.reason]) && !candidates.has(w.userId)) continue;
    if (cur && cur.source === 'AUTO' && cur.reason === w.reason) continue;
    // A higher automatic reason already holds the person: leave the row as it is.
    if (cur && cur.source === 'AUTO' && !candidates.has(w.userId)) continue;
    add.push(w);
  }
  return { changed, end, add };
};

/** Active people of a unit at these positions who use Direct Clients chats (Super Admins never are member rows). */
const unitPeople = async (tx: Prisma.TransactionClient, unitId: string | null, positions: ('HEAD' | 'DEPUTY')[]): Promise<string[]> => {
  if (!unitId) return [];
  const rows = await tx.membership.findMany({
    where: { unitId, position: { in: positions }, user: { accountStatus: 'ACTIVE', deletedAt: null } },
    select: { userId: true },
  });
  return usersWithChats(tx, rows.map((r) => r.userId));
};

const usersWithChats = async (tx: Prisma.TransactionClient, ids: string[]): Promise<string[]> => {
  const unique = [...new Set(ids)];
  if (!unique.length) return [];
  const users = await tx.user.findMany({
    where: { id: { in: unique }, accountStatus: 'ACTIVE', deletedAt: null },
    select: { id: true, systemRole: true, dcAccess: { select: { useChats: true, manageClients: true, automation: true } } },
  });
  return users.filter((u) => memberUsesChats(u, u.dcAccess)).map((u) => u.id);
};

/** Reads the people the routing brings: the Ops Manager, the team's Head, the Sales team's Heads and Deputies. */
export const resolveRoutingPeople = async (tx: Prisma.TransactionClient, r: DcRouting): Promise<DcRoutingPeople> => {
  const [ops, teamLeaders, salesLeaders] = await Promise.all([
    r.opsManagerId ? usersWithChats(tx, [r.opsManagerId]) : Promise.resolve([]),
    unitPeople(tx, r.teamId, ['HEAD']),
    unitPeople(tx, r.salesTeamId, ['HEAD', 'DEPUTY']),
  ]);
  return { opsManager: ops[0] ?? null, teamLeaders, salesLeaders };
};

export type ApplyRoutingResult = DcRoutingDiff & { before: DcRouting; after: DcRouting };

/**
 * Saves a routing change in the caller's transaction: updates the client, ends and adds member rows, and writes one
 * ROUTING_CHANGED audit row. An UNASSIGNED client becomes ACTIVE once any routing field is set. Returns the diff
 * so the caller can send realtime events and notifications after the commit.
 */
export const applyRouting = async (
  tx: Prisma.TransactionClient,
  args: { clientId: string; actorId: string | null; routing: Partial<DcRouting>; now?: Date },
): Promise<ApplyRoutingResult> => {
  const now = args.now ?? new Date();
  const client = await tx.directClient.findUniqueOrThrow({
    where: { id: args.clientId },
    select: { opsManagerId: true, teamId: true, salesTeamId: true, status: true },
  });
  const before: DcRouting = { opsManagerId: client.opsManagerId, teamId: client.teamId, salesTeamId: client.salesTeamId };
  const after: DcRouting = {
    opsManagerId: args.routing.opsManagerId !== undefined ? args.routing.opsManagerId : before.opsManagerId,
    teamId: args.routing.teamId !== undefined ? args.routing.teamId : before.teamId,
    salesTeamId: args.routing.salesTeamId !== undefined ? args.routing.salesTeamId : before.salesTeamId,
  };
  const active = await tx.dcMember.findMany({
    where: { clientId: args.clientId, leftAt: null },
    select: { userId: true, side: true, source: true, reason: true },
  });
  const people = await resolveRoutingPeople(tx, after);
  const diff = routingDiff(before, after, active, people);
  if (!diff.changed.length) return { ...diff, before, after };

  const becomesActive = client.status === 'UNASSIGNED' && !!(after.opsManagerId || after.teamId || after.salesTeamId);
  await tx.directClient.update({ where: { id: args.clientId }, data: { ...after, ...(becomesActive ? { status: 'ACTIVE' } : {}) } });
  // ADR 0144: a single-value change replaces that kind's link rows, so the two never disagree.
  const one = (v: string | null) => (v ? [v] : []);
  await writeLinks(tx, args.clientId, {
    ...(diff.changed.includes('opsManagerId') ? { managers: one(after.opsManagerId) } : {}),
    ...(diff.changed.includes('teamId') ? { opsTeams: one(after.teamId) } : {}),
    ...(diff.changed.includes('salesTeamId') ? { salesTeams: one(after.salesTeamId) } : {}),
  });

  if (diff.end.length) {
    await tx.dcMember.updateMany({ where: { clientId: args.clientId, userId: { in: diff.end }, leftAt: null }, data: { leftAt: now, unreadCount: 0 } });
    await dropContactGrants(tx, { clientIds: [args.clientId], userIds: diff.end }, args.actorId, 'left the chat');
  }
  for (const a of diff.add) {
    const data = { side: a.side, source: a.source, reason: a.reason, addedById: args.actorId, leftAt: null };
    await tx.dcMember.upsert({
      where: { clientId_userId: { clientId: args.clientId, userId: a.userId } },
      create: { clientId: args.clientId, userId: a.userId, ...data, joinedAt: now },
      // A returning person starts with no unread messages; one still active keeps their count.
      update: activeHas(active, a.userId) ? data : { ...data, joinedAt: now, unreadCount: 0 },
    });
  }

  const changes: Record<string, [string | null, string | null]> = {};
  for (const f of diff.changed) changes[f] = [before[f], after[f]];
  await tx.dcAuditLog.create({
    data: { clientId: args.clientId, actorId: args.actorId, action: 'ROUTING_CHANGED', changes: { ...changes, ended: diff.end, added: diff.add.map((a) => a.userId) } },
  });
  return { ...diff, before, after };
};

const activeHas = (active: DcActiveMember[], userId: string) => active.some((m) => m.userId === userId);
