import type { Prisma } from '../../../generated/prisma/client';
import { departmentKindOf } from '../../authz/rules';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { FORBIDDEN, linesHeadedBy, loadDcViewers, opsManages, salesManages, teamsUnderLines, unitsOfKind, type DcCtx } from './dc.context';
import { publishDcClient, publishDcRemoved } from './dc.events';
import { grantChatAccess } from './dc.grant';
import { dropContactGrants } from './dc.contact-access';
import { applyRouting, type ApplyRoutingResult, type DcRouting } from './dc.membership';
import { DC_NOTICE, notifyDc, type DcNoticeClient } from './dc.notify';
import type { DcClientInput, Ref } from './dc.view';
import type { PutPeopleBody } from './dc.validation';
import { loadVisibleClient, opsManagerRefs } from './dc.client.service';

// ADR 0140 §7: the People panel. Every field is checked against the table; a field the caller may not change must
// equal the current value, or the call gets 403 naming the field.

type Db = Prisma.TransactionClient;
type ClientShape = Pick<DcClientInput, 'opsManagerId' | 'teamId' | 'salesTeamId' | 'createdById' | 'status'>;

export type DcPerson = { id: string; name: string; badge: 'Ops Manager' | 'Team Leader' | 'Member' | 'Helper' | 'Sales Leader' | 'Sales member'; checked: boolean; fixed: boolean; team?: string };

const LABEL = {
  opsManagerId: 'the Ops Manager',
  teamId: 'the team',
  opsMemberIds: 'the Operations members',
  otherTeamIds: 'people from other teams',
  salesTeamId: 'the Sales team',
  salesMemberIds: 'the Sales members',
} as const;
type Field = keyof typeof LABEL;

const LOCKED_BY: Record<Field, string> = {
  opsManagerId: 'Super Admin or Sales Leader',
  teamId: 'Super Admin, Sales Leader or Ops Manager',
  opsMemberIds: 'Super Admin, Ops Manager or Team Leader',
  otherTeamIds: 'Super Admin or Ops Manager',
  salesTeamId: 'Super Admin, Sales Leader or Ops Manager',
  salesMemberIds: 'Super Admin or Sales Leader',
};

const locked = (f: Field) => new AppError(403, `You can't change ${LABEL[f]}`, '', 'FIELD_LOCKED');

export type FieldPerms = Record<Field, boolean> & { panel: boolean; salesTeamOwnOnly: boolean };

export const fieldPerms = (ctx: DcCtx, c: ClientShape): FieldPerms => {
  const w = ctx.roles.writer;
  const sa = ctx.roles.superAdmin;
  const sl = salesManages(ctx, c);
  const om = opsManages(ctx, c);
  const tl = !!c.teamId && ctx.roles.ledTeams.includes(c.teamId);
  return {
    panel: sa || sl || om || tl,
    opsManagerId: w && (sa || sl),
    teamId: w && (sa || sl || om),
    opsMemberIds: w && (sa || om || tl),
    otherTeamIds: w && (sa || om),
    salesTeamId: w && (sa || sl || om),
    salesMemberIds: w && (sa || (sl && !!c.salesTeamId && ctx.roles.salesLeaderTeams.includes(c.salesTeamId))),
    // A Sales Leader who is not also the Super Admin or this client's Ops Manager picks only their own Sales team.
    salesTeamOwnOnly: !sa && !om,
  };
};

const isTeamOf = (ctx: DcCtx, unitId: string, kind: 'OPERATION' | 'SALES') => {
  const n = ctx.tree.get(unitId);
  return !!n && n.type === 'TEAM' && n.isActive && departmentKindOf(ctx.tree, unitId) === kind;
};

/** Checks a routing change: rights per field, the Ops Manager is a line Head, the team sits under their line. */
export const checkRoutingRequest = async (ctx: DcCtx, c: ClientShape, before: DcRouting, after: DcRouting): Promise<void> => {
  const perms = fieldPerms(ctx, c);
  for (const f of ['opsManagerId', 'teamId', 'salesTeamId'] as const) {
    if (before[f] !== after[f] && !perms[f]) throw locked(f);
  }
  if (after.opsManagerId && after.opsManagerId !== before.opsManagerId) {
    if (!(await linesHeadedBy(prisma, ctx.tree, after.opsManagerId)).length) throw new AppError(422, 'The Ops Manager must be the Head of an Operation service line');
  }
  if (after.teamId && (after.teamId !== before.teamId || after.opsManagerId !== before.opsManagerId)) {
    if (!isTeamOf(ctx, after.teamId, 'OPERATION')) throw new AppError(422, 'Pick an Operation team');
    if (!after.opsManagerId) throw new AppError(422, 'Pick the Ops Manager first');
    const teams = teamsUnderLines(ctx.tree, await linesHeadedBy(prisma, ctx.tree, after.opsManagerId));
    if (!teams.includes(after.teamId)) throw new AppError(422, "This team is not under the chosen Ops Manager's line");
  }
  if (after.salesTeamId && after.salesTeamId !== before.salesTeamId) {
    if (!isTeamOf(ctx, after.salesTeamId, 'SALES')) throw new AppError(422, 'Pick a Sales team');
    if (perms.salesTeamOwnOnly && !ctx.roles.salesLeaderTeams.includes(after.salesTeamId)) throw new AppError(403, 'You can only pick your own Sales team', '', 'FIELD_LOCKED');
  }
};

// ---------------------------------------------------------------- notices after a routing change

export type RoutingNotices = { publish: (db: Db, clientId: string) => Promise<void> };

/** Saves the notices for a routing change inside the transaction; publish() sends them and the live events. */
export const routingNotices = async (tx: Db, client: DcNoticeClient, r: ApplyRoutingResult, actorId: string | null, manualAdded: string[] = [], manualEnded: string[] = []): Promise<RoutingNotices> => {
  const notOwn = (ids: string[]) => ids.filter((u) => u !== actorId);
  const routed = r.changed.includes('opsManagerId') && r.after.opsManagerId ? notOwn(r.add.filter((a) => a.reason === 'OPS_MANAGER').map((a) => a.userId)) : [];
  const teamSet = r.changed.includes('teamId') && r.after.teamId ? notOwn(r.add.filter((a) => a.reason === 'TEAM_LEADER').map((a) => a.userId)) : [];
  const told = new Set([...routed, ...teamSet]);
  const added = notOwn([...r.add.map((a) => a.userId), ...manualAdded]).filter((u) => !told.has(u));
  const publishers = [
    await notifyDc(tx, routed, DC_NOTICE.CLIENT_ROUTED, client),
    await notifyDc(tx, teamSet, DC_NOTICE.TEAM_SET, client),
    await notifyDc(tx, added, DC_NOTICE.ADDED_TO_CHAT, client),
  ];
  const ended = [...new Set([...r.end, ...manualEnded])];
  return {
    publish: async (db, clientId) => {
      for (const p of publishers) await p.publish();
      await publishDcRemoved(db, clientId, ended);
      await publishDcClient(db, clientId, ended);
    },
  };
};

// ---------------------------------------------------------------- reading the panel

type UserLite = { id: string; fullName: string; systemRole: string; dcAccess: { useChats: boolean; manageClients: boolean; automation: boolean } | null };
const userLite = { id: true, fullName: true, systemRole: true, dcAccess: { select: { useChats: true, manageClients: true, automation: true } } } as const;

const unitPeople = async (unitId: string | null, positions: ('HEAD' | 'DEPUTY' | 'MEMBER' | 'MANAGER')[]): Promise<UserLite[]> => {
  if (!unitId) return [];
  const rows = await prisma.membership.findMany({
    where: { unitId, position: { in: positions }, user: { accountStatus: 'ACTIVE', deletedAt: null } },
    select: { user: { select: userLite } },
    orderBy: { user: { fullName: 'asc' } },
  });
  return withChats(rows.map((r) => r.user));
};

/** People who may be picked: never a Super Admin. ADR 0144 §6: someone without chat access gets it when added. */
const withChats = async <T extends { id: string }>(users: T[]): Promise<T[]> => {
  const viewers = await loadDcViewers(prisma, users.map((u) => u.id));
  return users.filter((u) => viewers.has(u.id) && !viewers.get(u.id)?.roles.superAdmin);
};

const teamNameOf = async (ctx: DcCtx, userIds: string[]): Promise<Map<string, string>> => {
  if (!userIds.length) return new Map();
  const teams = new Set(unitsOfKind(ctx.tree, 'OPERATION'));
  const rows = await prisma.membership.findMany({ where: { userId: { in: userIds }, unitId: { in: [...teams] } }, select: { userId: true, unitId: true } });
  const out = new Map<string, string>();
  for (const r of rows) if (!out.has(r.userId)) out.set(r.userId, ctx.tree.get(r.unitId)?.name ?? '');
  return out;
};

const unitRef = (ctx: DcCtx, id: string | null): Ref => {
  const n = id ? ctx.tree.get(id) : undefined;
  return n ? { id: n.id, name: n.name ?? '' } : null;
};

const unitRefs = (ctx: DcCtx, ids: string[]): NonNullable<Ref>[] =>
  ids.map((id) => unitRef(ctx, id)).filter((r): r is NonNullable<Ref> => !!r).sort((a, b) => a.name.localeCompare(b.name));

const activeRows = (clientId: string) =>
  prisma.dcMember.findMany({ where: { clientId, leftAt: null }, select: { userId: true, source: true, reason: true, user: { select: { fullName: true } } } });

export const getPeople = async (ctx: DcCtx, clientId: string) => {
  const c = await loadVisibleClient(ctx, clientId);
  const perms = fieldPerms(ctx, c);
  if (!perms.panel) throw new AppError(403, FORBIDDEN);
  const [rows, teamLeaders, teamMembers, salesLeaders, salesMembers] = await Promise.all([
    activeRows(clientId),
    unitPeople(c.teamId, ['HEAD']),
    unitPeople(c.teamId, ['DEPUTY', 'MEMBER']),
    unitPeople(c.salesTeamId, ['HEAD', 'DEPUTY']),
    unitPeople(c.salesTeamId, ['MEMBER']),
  ]);
  const manual = (reason: string) => new Set(rows.filter((r) => r.source === 'MANUAL' && r.reason === reason).map((r) => r.userId));
  const teamPicked = manual('TEAM_MEMBER');
  const helpers = rows.filter((r) => r.reason === 'OTHER_TEAM');
  const salesPicked = manual('SALES_MEMBER');
  const helperTeams = await teamNameOf(ctx, helpers.map((h) => h.userId));

  const opsItems: DcPerson[] = [];
  const seen = new Set<string>();
  const push = (list: DcPerson[], p: DcPerson) => {
    if (seen.has(p.id)) return;
    seen.add(p.id);
    list.push(p);
  };
  if (c.opsManager) push(opsItems, { id: c.opsManager.id, name: c.opsManager.fullName, badge: 'Ops Manager', checked: true, fixed: true });
  for (const u of teamLeaders) push(opsItems, { id: u.id, name: u.fullName, badge: 'Team Leader', checked: true, fixed: true });
  for (const u of teamMembers) push(opsItems, { id: u.id, name: u.fullName, badge: 'Member', checked: teamPicked.has(u.id), fixed: false });
  for (const h of helpers) push(opsItems, { id: h.userId, name: h.user.fullName, badge: 'Helper', checked: true, fixed: false, team: helperTeams.get(h.userId) ?? '' });

  const salesItems: DcPerson[] = [];
  for (const u of salesLeaders) push(salesItems, { id: u.id, name: u.fullName, badge: 'Sales Leader', checked: true, fixed: true });
  for (const u of salesMembers) push(salesItems, { id: u.id, name: u.fullName, badge: 'Sales member', checked: salesPicked.has(u.id), fixed: false });

  const lockedBy = (f: Field, editable: boolean) => (editable ? {} : { lockedBy: LOCKED_BY[f] });
  const teamOptions = perms.teamId && c.opsManagerId ? unitRefs(ctx, teamsUnderLines(ctx.tree, await linesHeadedBy(prisma, ctx.tree, c.opsManagerId))) : undefined;
  const salesOptions = perms.salesTeamId ? unitRefs(ctx, perms.salesTeamOwnOnly ? ctx.roles.salesLeaderTeams : unitsOfKind(ctx.tree, 'SALES')) : undefined;

  return {
    opsManager: {
      value: c.opsManager ? { id: c.opsManager.id, name: c.opsManager.fullName } : null,
      ...(perms.opsManagerId ? { options: await opsManagerRefs(ctx.tree) } : {}),
      editable: perms.opsManagerId,
      ...lockedBy('opsManagerId', perms.opsManagerId),
    },
    team: {
      value: unitRef(ctx, c.teamId),
      ...(teamOptions ? { options: teamOptions } : {}),
      editable: perms.teamId,
      ...lockedBy('teamId', perms.teamId),
      ...(perms.teamId && !c.opsManagerId ? { disabledReason: 'Pick the Ops Manager first' } : {}),
    },
    opsPeople: { items: opsItems, editable: perms.opsMemberIds, canAddOtherTeam: perms.otherTeamIds },
    salesTeam: {
      value: unitRef(ctx, c.salesTeamId),
      ...(salesOptions ? { options: salesOptions } : {}),
      editable: perms.salesTeamId,
      ...lockedBy('salesTeamId', perms.salesTeamId),
    },
    salesPeople: { items: salesItems, editable: perms.salesMemberIds },
    memberCount: rows.length,
  };
};

// ---------------------------------------------------------------- saving the panel

const sameSet = (a: Iterable<string>, b: Iterable<string>) => {
  const x = new Set(a);
  const y = new Set(b);
  return x.size === y.size && [...x].every((v) => y.has(v));
};

const MANUAL_REASONS = { opsMemberIds: 'TEAM_MEMBER', otherTeamIds: 'OTHER_TEAM', salesMemberIds: 'SALES_MEMBER' } as const;
const SIDE = { TEAM_MEMBER: 'OPERATION', OTHER_TEAM: 'OPERATION', SALES_MEMBER: 'SALES' } as const;

export const putPeople = async (ctx: DcCtx, clientId: string, body: PutPeopleBody) => {
  const c = await loadVisibleClient(ctx, clientId);
  const perms = fieldPerms(ctx, c);
  if (!perms.panel) throw new AppError(403, FORBIDDEN);
  if (c.status === 'ARCHIVED') throw new AppError(409, 'This client is archived');

  const before: DcRouting = { opsManagerId: c.opsManagerId, teamId: c.teamId, salesTeamId: c.salesTeamId };
  const after: DcRouting = { opsManagerId: body.opsManagerId, teamId: body.teamId, salesTeamId: body.salesTeamId };
  const rows = await activeRows(clientId);
  const current = (reason: string) => rows.filter((r) => r.source === 'MANUAL' && r.reason === reason).map((r) => r.userId);
  for (const f of ['opsMemberIds', 'otherTeamIds', 'salesMemberIds'] as const) {
    if (!sameSet(body[f], current(MANUAL_REASONS[f])) && !perms[f]) throw locked(f);
  }
  await checkRoutingRequest(ctx, c, before, after);

  // Who may be picked for each list, for the routing after the change.
  const [teamMembers, salesMembers] = await Promise.all([unitPeople(after.teamId, ['DEPUTY', 'MEMBER']), unitPeople(after.salesTeamId, ['MEMBER'])]);
  const opsTeams = unitsOfKind(ctx.tree, 'OPERATION');
  const helperRows = body.otherTeamIds.length
    ? await prisma.membership.findMany({
        where: { userId: { in: body.otherTeamIds }, unitId: { in: opsTeams.filter((t) => t !== after.teamId) }, user: { accountStatus: 'ACTIVE', deletedAt: null } },
        select: { user: { select: userLite } },
      })
    : [];
  const valid = {
    opsMemberIds: new Set(teamMembers.map((u) => u.id)),
    otherTeamIds: new Set((await withChats(helperRows.map((r) => r.user))).map((u) => u.id)),
    salesMemberIds: new Set(salesMembers.map((u) => u.id)),
  };
  // A person already picked who no longer fits (their team changed here) is dropped; a new pick that does not fit is refused.
  const desired = {} as Record<keyof typeof MANUAL_REASONS, string[]>;
  for (const f of ['opsMemberIds', 'otherTeamIds', 'salesMemberIds'] as const) {
    const cur = new Set(current(MANUAL_REASONS[f]));
    desired[f] = [...new Set(body[f])].filter((id) => {
      if (valid[f].has(id)) return true;
      if (cur.has(id)) return false;
      throw new AppError(422, `Someone in ${LABEL[f]} cannot be added to this chat`);
    });
  }

  const now = new Date();
  const result = await prisma.$transaction(async (tx) => {
    const routing = await applyRouting(tx, { clientId, actorId: ctx.roles.userId, routing: after });
    const active = await tx.dcMember.findMany({ where: { clientId, leftAt: null }, select: { userId: true, source: true, reason: true } });
    const activeBy = new Map(active.map((m) => [m.userId, m]));
    const added: string[] = [];
    const ended: string[] = [];
    const changes: Record<string, { added: string[]; removed: string[] }> = {};
    for (const f of ['opsMemberIds', 'otherTeamIds', 'salesMemberIds'] as const) {
      const reason = MANUAL_REASONS[f];
      const want = new Set(desired[f]);
      const have = active.filter((m) => m.source === 'MANUAL' && m.reason === reason).map((m) => m.userId);
      const remove = have.filter((u) => !want.has(u));
      const add = [...want].filter((u) => !activeBy.has(u));
      if (remove.length) {
        await tx.dcMember.updateMany({ where: { clientId, userId: { in: remove }, leftAt: null }, data: { leftAt: now, unreadCount: 0 } });
        await dropContactGrants(tx, { clientIds: [clientId], userIds: remove }, ctx.roles.userId, 'left the chat');
      }
      for (const userId of add) {
        const data = { side: SIDE[reason], source: 'MANUAL' as const, reason, addedById: ctx.roles.userId, leftAt: null, joinedAt: now, unreadCount: 0 };
        await tx.dcMember.upsert({ where: { clientId_userId: { clientId, userId } }, create: { clientId, userId, ...data }, update: data });
      }
      if (remove.length || add.length) changes[reason] = { added: add, removed: remove };
      added.push(...add);
      ended.push(...remove);
    }
    if (Object.keys(changes).length) await tx.dcAuditLog.create({ data: { clientId, actorId: ctx.roles.userId, action: 'PEOPLE_CHANGED', changes } });
    const client = await tx.directClient.findUniqueOrThrow({ where: { id: clientId }, select: { id: true, name: true, projectName: true } });
    await grantChatAccess(tx, added, ctx.roles.userId, client);
    return routingNotices(tx, client, routing, ctx.roles.userId, added, ended);
  });
  await result.publish(prisma, clientId);
  return getPeople(ctx, clientId);
};
