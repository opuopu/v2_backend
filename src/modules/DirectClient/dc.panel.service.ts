import { createHash } from 'crypto';
import type { Prisma } from '../../../generated/prisma/client';
import { departmentKindOf } from '../../authz/rules';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { loadVisibleClient, opsManagerRefs } from './dc.client.service';
import { addContactGrants, contactCandidates, contactRightsOf, contactSub, dropContactGrants, type ContactCandidate } from './dc.contact-access';
import { linesHeadedBy, loadDcViewers, superAdminIds, teamsUnderLines, unitsOfKind, type DcCtx } from './dc.context';
import { publishDcClient, publishDcRemoved } from './dc.events';
import { grantChatAccess } from './dc.grant';
import { loadLinks, writeLinks, type DcLinks } from './dc.links';
import type { DcMemberReason, DcSide } from './dc.membership';
import { DC_NOTICE, notifyDc } from './dc.notify';
import type { PanelOptionsQuery, PutPanelBody } from './dc.validation';

// ADR 0144: the "People in this chat" panel. Several Ops Managers, Operation teams and Sales teams; permissions per
// table E of the People panel spec; one save = one request, one transaction, one audit row.

type Db = Prisma.TransactionClient;

export type PanelRole = 'SUPER_ADMIN' | 'OPS_MANAGER' | 'SALES_LEADER' | 'READ_ONLY';
export type PanelCan = {
  managers: 'many' | 'self' | 'none';
  opsTeams: 'any' | 'own' | 'none';
  opsMembers: 'any' | 'own' | 'none';
  salesTeams: 'many' | 'one' | 'none';
  salesMembers: 'any' | 'own' | 'none';
};

export const STALE = 'Someone changed the people in this chat. Reload to see it.';
const deny = (message: string) => new AppError(403, message, '', 'FIELD_LOCKED');

// ---------------------------------------------------------------- state

type MemberRow = {
  userId: string;
  source: 'AUTO' | 'MANUAL';
  reason: DcMemberReason;
  side: DcSide;
  addedById: string | null;
  unreadCount: number;
};

/** `grants`: people given the contact details (ADR 0145). */
type State = { links: DcLinks; rows: MemberRow[]; grants: string[]; version: string };

const versionOf = (links: DcLinks, rows: MemberRow[], grants: string[]): string =>
  createHash('sha1')
    .update(
      JSON.stringify([links.managers, links.opsTeams, links.salesTeams, rows.map((r) => `${r.userId}:${r.source}:${r.reason}`).sort(), [...grants].sort()]),
    )
    .digest('hex')
    .slice(0, 16);

const loadState = async (db: Db | typeof prisma, clientId: string): Promise<State> => {
  const [links, rows, grantRows] = await Promise.all([
    loadLinks(db as Db, clientId),
    (db as Db).dcMember.findMany({
      where: { clientId, leftAt: null },
      select: {
        userId: true,
        source: true,
        reason: true,
        side: true,
        addedById: true,
        unreadCount: true,
      },
    }),
    (db as Db).dcContactAccess.findMany({ where: { clientId }, select: { userId: true } }),
  ]);
  const grants = grantRows.map((g) => g.userId);
  return {
    links,
    rows: rows as MemberRow[],
    grants,
    version: versionOf(links, rows as MemberRow[], grants),
  };
};

// ---------------------------------------------------------------- org helpers

type Person = {
  id: string;
  fullName: string;
  active: boolean;
  systemRole: string;
};
const personSelect = {
  id: true,
  fullName: true,
  accountStatus: true,
  deletedAt: true,
  systemRole: true,
} as const;
const toPerson = (u: { id: string; fullName: string; accountStatus: string; deletedAt: Date | null; systemRole: string }): Person => ({
  id: u.id,
  fullName: u.fullName,
  active: u.accountStatus === 'ACTIVE' && u.deletedAt === null,
  systemRole: u.systemRole,
});

const peopleById = async (ids: string[]): Promise<Map<string, Person>> => {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  const rows = await prisma.user.findMany({
    where: { id: { in: unique } },
    select: personSelect,
  });
  return new Map(rows.map((r) => [r.id, toPerson(r)]));
};

type UnitMember = {
  unitId: string;
  userId: string;
  position: string;
  fullName: string;
};

/** Active, non-Super-Admin people of these units. */
const unitMembers = async (unitIds: string[]): Promise<UnitMember[]> => {
  if (!unitIds.length) return [];
  const rows = await prisma.membership.findMany({
    where: {
      unitId: { in: unitIds },
      user: {
        accountStatus: 'ACTIVE',
        deletedAt: null,
        systemRole: { not: 'SUPER_ADMIN' },
      },
    },
    select: {
      unitId: true,
      userId: true,
      position: true,
      user: { select: { fullName: true } },
    },
    orderBy: { user: { fullName: 'asc' } },
  });
  return rows.map((r) => ({
    unitId: r.unitId,
    userId: r.userId,
    position: r.position,
    fullName: r.user.fullName,
  }));
};

const isOpsLeader = (m: UnitMember) => m.position === 'HEAD';
const isSalesLeaderPos = (m: UnitMember) => m.position === 'HEAD' || m.position === 'DEPUTY';

/** Teams under each manager's lines (only active managers head lines). */
const teamsByManager = async (ctx: DcCtx, managerIds: string[]): Promise<Map<string, string[]>> => {
  const out = new Map<string, string[]>();
  for (const id of managerIds) out.set(id, teamsUnderLines(ctx.tree, await linesHeadedBy(prisma, ctx.tree, id)));
  return out;
};

const unitName = (ctx: DcCtx, id: string) => ctx.tree.get(id)?.name ?? '';
const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;
const isTeamOf = (ctx: DcCtx, id: string, kind: 'OPERATION' | 'SALES') => {
  const n = ctx.tree.get(id);
  return !!n && n.type === 'TEAM' && n.isActive && departmentKindOf(ctx.tree, id) === kind;
};

// ---------------------------------------------------------------- role and rights

const roleOf = (ctx: DcCtx, links: DcLinks): PanelRole => {
  const r = ctx.roles;
  if (!r.live) return 'READ_ONLY';
  if (r.superAdmin) return 'SUPER_ADMIN';
  if (!r.writer) return 'READ_ONLY';
  if (r.isOpsManager && (links.managers.includes(r.userId) || links.opsTeams.some((t) => r.opsManagedTeams.includes(t)))) return 'OPS_MANAGER';
  if (r.isSalesLeader && links.salesTeams.some((t) => r.salesLeaderTeams.includes(t))) return 'SALES_LEADER';
  return 'READ_ONLY';
};

const CAN: Record<PanelRole, PanelCan> = {
  SUPER_ADMIN: {
    managers: 'many',
    opsTeams: 'any',
    opsMembers: 'any',
    salesTeams: 'many',
    salesMembers: 'any',
  },
  OPS_MANAGER: {
    managers: 'self',
    opsTeams: 'own',
    opsMembers: 'own',
    salesTeams: 'one',
    salesMembers: 'none',
  },
  SALES_LEADER: {
    managers: 'none',
    opsTeams: 'none',
    opsMembers: 'none',
    salesTeams: 'none',
    salesMembers: 'own',
  },
  READ_ONLY: {
    managers: 'none',
    opsTeams: 'none',
    opsMembers: 'none',
    salesTeams: 'none',
    salesMembers: 'none',
  },
};

/** Whether the caller may take each kind of thing out (or put it in). `locked` in the GET body is the negation. */
type Rights = {
  role: PanelRole;
  can: PanelCan;
  manager: (id: string) => boolean;
  opsTeam: (id: string) => boolean;
  opsMember: (userId: string, teamIds: string[]) => boolean;
  salesTeam: (id: string) => boolean;
  salesMember: (userId: string, teamIds: string[]) => boolean;
  other: (userId: string, addedById: string | null, opsTeamIds: string[]) => boolean;
};

const rightsOf = (ctx: DcCtx, links: DcLinks): Rights => {
  const role = roleOf(ctx, links);
  const me = ctx.roles.userId;
  const own = new Set(ctx.roles.opsManagedTeams);
  const ownSales = new Set(ctx.roles.salesLeaderTeams);
  const notMe = (id: string) => id !== me;
  const sa = role === 'SUPER_ADMIN';
  const om = role === 'OPS_MANAGER';
  return {
    role,
    can: CAN[role],
    manager: (id) => sa && notMe(id),
    opsTeam: (id) => sa || (om && own.has(id)),
    // An Ops Manager touches a member only when all of that person's chosen teams are their own.
    opsMember: (u, teams) => notMe(u) && (sa || (om && teams.length > 0 && teams.every((t) => own.has(t)))),
    salesTeam: () => sa || om,
    salesMember: (u, teams) => notMe(u) && (sa || (role === 'SALES_LEADER' && teams.some((t) => ownSales.has(t)))),
    other: (u, addedBy, teams) => notMe(u) && (sa || (om && (addedBy === me || teams.some((t) => own.has(t))))),
  };
};

// ---------------------------------------------------------------- GET

const REASON_ROLE: Record<DcMemberReason, 'OPS_MANAGER' | 'TEAM_LEADER' | 'SALES_LEADER' | 'MEMBER'> = {
  OPS_MANAGER: 'OPS_MANAGER',
  TEAM_LEADER: 'TEAM_LEADER',
  SALES_LEADER: 'SALES_LEADER',
  TEAM_MEMBER: 'MEMBER',
  OTHER_TEAM: 'MEMBER',
  SALES_MEMBER: 'MEMBER',
};

const build = async (ctx: DcCtx, st: State) => {
  const { links, rows } = st;
  const rights = rightsOf(ctx, links);
  const [opsMembersOfTeams, salesMembersOfTeams, admins, byManager, viewers] = await Promise.all([
    unitMembers(links.opsTeams),
    unitMembers(links.salesTeams),
    superAdminIds(prisma),
    teamsByManager(ctx, links.managers),
    loadDcViewers(prisma, rows.map((r) => r.userId), ctx.tree),
  ]);
  const people = await peopleById([...links.managers, ...rows.map((r) => r.userId), ...admins]);
  const name = (id: string) => people.get(id)?.fullName ?? '';
  const active = (id: string) => people.get(id)?.active ?? false;

  const opsTeamsOf = (u: string) => [...new Set(opsMembersOfTeams.filter((m) => m.userId === u).map((m) => m.unitId))];
  const salesTeamsOf = (u: string) => [...new Set(salesMembersOfTeams.filter((m) => m.userId === u).map((m) => m.unitId))];
  const leaderOf = (list: UnitMember[], teamId: string, isLeader: (m: UnitMember) => boolean) => {
    const l = list.find((m) => m.unitId === teamId && m.position === 'HEAD') ?? list.find((m) => m.unitId === teamId && isLeader(m));
    return l ? { id: l.userId, name: l.fullName } : null;
  };

  const managers = links.managers.map((id) => ({
    id,
    name: name(id),
    active: active(id),
    locked: !rights.manager(id),
  }));
  const opsTeams = links.opsTeams.map((id) => {
    const managerId = links.managers.find((m) => byManager.get(m)?.includes(id)) ?? null;
    return {
      id,
      name: unitName(ctx, id),
      managerId,
      managerName: managerId ? name(managerId) : null,
      mine: ctx.roles.opsManagedTeams.includes(id),
      leader: leaderOf(opsMembersOfTeams, id, isOpsLeader),
      locked: !rights.opsTeam(id),
    };
  });
  const manual = (reason: DcMemberReason) => rows.filter((r) => r.source === 'MANUAL' && r.reason === reason);
  const opsMembers = manual('TEAM_MEMBER').map((r) => {
    const teamIds = opsTeamsOf(r.userId);
    return {
      userId: r.userId,
      name: name(r.userId),
      teamIds,
      active: active(r.userId),
      locked: !rights.opsMember(r.userId, teamIds),
    };
  });
  const salesTeams = links.salesTeams.map((id) => ({
    id,
    name: unitName(ctx, id),
    leader: leaderOf(salesMembersOfTeams, id, isSalesLeaderPos),
    locked: !rights.salesTeam(id),
  }));
  const salesMembers = manual('SALES_MEMBER').map((r) => {
    const teams = salesTeamsOf(r.userId);
    return {
      userId: r.userId,
      name: name(r.userId),
      salesTeamId: teams[0] ?? null,
      active: active(r.userId),
      locked: !rights.salesMember(r.userId, teams),
    };
  });
  const others = manual('OTHER_TEAM').map((r) => ({
    userId: r.userId,
    name: name(r.userId),
    side: r.side,
    active: active(r.userId),
    locked: !rights.other(r.userId, r.addedById, opsTeamsOf(r.userId)),
  }));
  const removable = new Map<string, boolean>([
    ...opsMembers.map((m) => [m.userId, !m.locked] as const),
    ...salesMembers.map((m) => [m.userId, !m.locked] as const),
    ...others.map((m) => [m.userId, !m.locked] as const),
  ]);
  const inChat = [
    ...admins
      .filter((id) => active(id))
      .map((id) => ({
        userId: id,
        name: name(id),
        role: 'SUPER_ADMIN' as const,
        why: 'Always' as const,
        active: true,
        removable: false,
      })),
    ...rows.map((r) => ({
      userId: r.userId,
      name: name(r.userId),
      role: REASON_ROLE[r.reason],
      why: r.source === 'AUTO' ? ('Auto' as const) : ('Member' as const),
      active: active(r.userId),
      removable: r.source === 'MANUAL' && (removable.get(r.userId) ?? false),
    })),
  ].sort((a, b) => a.name.localeCompare(b.name));

  // ---- Contact details (ADR 0145): eligible members with their saved grant, then the people who see by role.
  const crights = contactRightsOf(rights.role, ctx.roles);
  const candidates = contactCandidates({ rows, opsPeople: opsMembersOfTeams, salesPeople: salesMembersOfTeams, viewers });
  const contactRow = (c: ContactCandidate) => ({
    userId: c.userId,
    name: name(c.userId),
    sub: contactSub(c, (id) => unitName(ctx, id)),
    granted: c.kind !== 'BY_ROLE' && st.grants.includes(c.userId),
    byRole: c.kind === 'BY_ROLE',
    locked: !crights.may(c),
  });
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  const contact = {
    can: crights.can,
    people: [
      ...candidates
        .filter((c) => c.kind !== 'BY_ROLE')
        .map(contactRow)
        .sort(byName),
      ...[
        ...admins
          .filter((id) => active(id))
          .map((id) => contactRow({ userId: id, kind: 'BY_ROLE', teamIds: [], leader: false, roleLabel: 'Super Admin' })),
        ...candidates.filter((c) => c.kind === 'BY_ROLE' && !admins.includes(c.userId)).map(contactRow),
      ].sort(byName),
    ],
  };

  return {
    version: st.version,
    role: rights.role,
    can: rights.can,
    contact,
    managers,
    opsTeams,
    opsMembers,
    salesTeams,
    salesMembers,
    others,
    inChat,
  };
};

export const getPanel = async (ctx: DcCtx, clientId: string) => {
  await loadVisibleClient(ctx, clientId);
  return build(ctx, await loadState(prisma, clientId));
};

// ---------------------------------------------------------------- options

type Item = {
  id: string;
  name: string;
  sub: string | null;
  auto: boolean;
  locked: boolean;
};
type Group = { id: string; title: string; items: Item[] };

/** Team items: the panel reads a new team's leader from this exact text. */
const leaderSub = (name?: string) => (name ? `Leader: ${name}` : 'No leader yet');
const ids = (v?: string) =>
  v
    ? v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
const matches = (q: string | undefined, name: string) => !q || name.toLowerCase().includes(q.toLowerCase());

export const panelOptions = async (ctx: DcCtx, clientId: string, q: PanelOptionsQuery): Promise<{ groups: Group[] }> => {
  await loadVisibleClient(ctx, clientId);
  const st = await loadState(prisma, clientId);
  const rights = rightsOf(ctx, st.links);
  const { can } = rights;
  const none = () => deny("You can't pick these in this chat");
  const me = ctx.roles.userId;

  if (q.kind === 'managers') {
    if (can.managers !== 'many') throw none();
    const items = (await opsManagerRefs(ctx.tree))
      .filter((r) => matches(q.search, r.name))
      .map((r) => ({
        id: r.id,
        name: r.name,
        sub: null,
        auto: false,
        locked: false,
      }));
    return { groups: [{ id: 'managers', title: 'Ops Managers', items }] };
  }

  if (q.kind === 'opsTeams') {
    if (can.opsTeams === 'none') throw none();
    const managerIds = ids(q.managerIds) ?? st.links.managers;
    const byManager = await teamsByManager(ctx, managerIds);
    const leaders = (await unitMembers([...byManager.values()].flat())).filter(isOpsLeader);
    const managerNames = await peopleById(managerIds);
    const groups: Group[] = [];
    for (const mId of managerIds) {
      const teams = (byManager.get(mId) ?? []).filter((t) => can.opsTeams === 'any' || ctx.roles.opsManagedTeams.includes(t));
      const items = teams
        .map((t) => ({
          id: t,
          name: unitName(ctx, t),
          sub: leaderSub(leaders.find((l) => l.unitId === t)?.fullName),
          auto: false,
          locked: false,
        }))
        .filter((i) => matches(q.search, i.name))
        .sort((a, b) => a.name.localeCompare(b.name));
      if (!items.length) continue;
      groups.push({
        id: mId,
        title: mId === me ? 'My teams' : `${firstName(managerNames.get(mId)?.fullName ?? '')}'s teams`,
        items,
      });
    }
    return { groups };
  }

  if (q.kind === 'opsMembers' || q.kind === 'salesMembers') {
    const ops = q.kind === 'opsMembers';
    const level = ops ? can.opsMembers : can.salesMembers;
    if (level === 'none') throw none();
    const wanted = (ops ? ids(q.teamIds) : ids(q.salesTeamIds)) ?? (ops ? st.links.opsTeams : st.links.salesTeams);
    const own = ops ? ctx.roles.opsManagedTeams : ctx.roles.salesLeaderTeams;
    const teams = wanted.filter((t) => isTeamOf(ctx, t, ops ? 'OPERATION' : 'SALES') && (level === 'any' || own.includes(t)));
    const members = await unitMembers(teams);
    const leads = ops ? isOpsLeader : isSalesLeaderPos;
    const groups = teams.map((t) => {
      const inTeam = members.filter((m) => m.unitId === t);
      const items = [
        ...inTeam.filter(leads).map((m) => ({
          id: m.userId,
          name: m.fullName,
          sub: ops ? 'Team Leader' : 'Sales Leader',
          auto: true,
          locked: true,
        })),
        ...inTeam
          .filter((m) => !leads(m))
          .map((m) => ({
            id: m.userId,
            name: m.fullName,
            sub: null,
            auto: false,
            locked: m.userId === me,
          })),
      ].filter((i) => matches(q.search, i.name));
      return { id: t, title: unitName(ctx, t), items };
    });
    return { groups: groups.filter((g) => g.items.length) };
  }

  if (q.kind === 'salesTeams') {
    if (can.salesTeams === 'none') throw none();
    const salesTeamIds = unitsOfKind(ctx.tree, 'SALES');
    const salesPeople = await unitMembers(salesTeamIds);
    const leaderName = (t: string) =>
      (salesPeople.find((m) => m.unitId === t && m.position === 'HEAD') ?? salesPeople.find((m) => m.unitId === t && isSalesLeaderPos(m)))?.fullName;
    const items = salesTeamIds
      .map((t) => ({
        id: t,
        name: unitName(ctx, t),
        sub: leaderSub(leaderName(t)),
        auto: false,
        locked: false,
      }))
      .filter((i) => matches(q.search, i.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { groups: [{ id: 'salesTeams', title: 'Sales teams', items }] };
  }

  // others: people from other teams can no longer be added; old app builds get an empty list.
  return {
    groups: [{ id: 'others', title: 'People from other teams', items: [] as Item[] }],
  };
};

// ---------------------------------------------------------------- PUT

const diff = (before: string[], after: string[]) => ({
  added: after.filter((x) => !before.includes(x)),
  removed: before.filter((x) => !after.includes(x)),
});
const uniq = (a: string[]) => [...new Set(a)];

const SIDE: Record<DcMemberReason, DcSide> = {
  OPS_MANAGER: 'OPERATION',
  TEAM_LEADER: 'OPERATION',
  TEAM_MEMBER: 'OPERATION',
  OTHER_TEAM: 'OPERATION',
  SALES_LEADER: 'SALES',
  SALES_MEMBER: 'SALES',
};
const AUTO_REASONS = new Set<DcMemberReason>(['OPS_MANAGER', 'TEAM_LEADER', 'SALES_LEADER']);

export const putPanel = async (ctx: DcCtx, clientId: string, body: PutPanelBody) => {
  const c = await loadVisibleClient(ctx, clientId);
  if (c.status === 'ARCHIVED') throw new AppError(409, 'This client is archived');
  const st = await loadState(prisma, clientId);
  if (body.version !== st.version) throw new AppError(409, STALE, '', 'STALE_VERSION');
  const rights = rightsOf(ctx, st.links);
  if (rights.role === 'READ_ONLY') throw deny("You can't change the people in this chat");
  const me = ctx.roles.userId;
  const cur = st.links;
  const manual = (reason: DcMemberReason) => st.rows.filter((r) => r.source === 'MANUAL' && r.reason === reason);

  const want = {
    managers: uniq(body.managerIds),
    opsTeams: uniq(body.opsTeamIds),
    salesTeams: uniq(body.salesTeamIds),
    opsMembers: uniq(body.opsMemberIds),
    salesMembers: uniq(body.salesMemberIds),
    others: uniq(body.otherIds),
  };

  // ---- 1. Managers
  const dm = diff(cur.managers, want.managers);
  if ((dm.added.length || dm.removed.length) && rights.can.managers !== 'many') throw deny("You can't change the Ops Managers");
  if (dm.removed.includes(me)) throw deny("You can't remove yourself from this chat");
  if (dm.added.length) {
    const heads = new Set((await opsManagerRefs(ctx.tree)).map((r) => r.id));
    if (dm.added.some((id) => !heads.has(id))) throw new AppError(422, 'An Ops Manager must be the Head of an Operation service line');
  }
  const managerPeople = await peopleById(want.managers);
  // Deactivated managers leave on save.
  const managers = want.managers.filter((id) => managerPeople.get(id)?.active);
  const byManager = await teamsByManager(ctx, uniq([...managers, ...dm.removed]));
  const underChosen = new Set(managers.flatMap((m) => byManager.get(m) ?? []));
  const underRemoved = new Set(dm.removed.flatMap((m) => byManager.get(m) ?? []));

  // ---- 2. Operation teams (a team of a removed manager goes with them)
  const dt = diff(cur.opsTeams, want.opsTeams);
  for (const t of [...dt.added, ...dt.removed]) {
    if (rights.can.opsTeams === 'none') throw deny("You can't change the Operation teams");
    if (!rights.opsTeam(t)) throw deny('You can only add or remove your own teams. This team belongs to another manager.');
  }
  for (const t of dt.added) {
    if (!isTeamOf(ctx, t, 'OPERATION')) throw new AppError(422, 'Pick an Operation team');
    if (!managers.length) throw new AppError(422, 'Pick the Ops Manager first');
    if (!underChosen.has(t)) throw new AppError(422, 'This team is not under a chosen Ops Manager');
  }
  const opsTeams = want.opsTeams.filter((t) => underChosen.has(t) || (!underRemoved.has(t) && cur.opsTeams.includes(t) && managers.length > 0));

  // ---- 3. Sales teams
  const ds = diff(cur.salesTeams, want.salesTeams);
  if (ds.added.length || ds.removed.length) {
    if (rights.can.salesTeams === 'none') throw deny("You can't change the Sales team. It is set by Super Admin or the Ops Manager.");
    if (rights.can.salesTeams === 'one' && want.salesTeams.length > 1) throw deny('You can pick one Sales team');
    for (const t of ds.added) if (!isTeamOf(ctx, t, 'SALES')) throw new AppError(422, 'Pick a Sales team');
  }
  const salesTeams = want.salesTeams;

  // ---- 4. Members. Rights are checked on the teams before the change (removals) and after it (additions).
  const [opsBefore, opsAfter, salesBefore, salesAfter] = await Promise.all([
    unitMembers(cur.opsTeams),
    unitMembers(opsTeams),
    unitMembers(cur.salesTeams),
    unitMembers(salesTeams),
  ]);
  const teamsIn = (list: UnitMember[], u: string, pred: (m: UnitMember) => boolean = () => true) =>
    uniq(list.filter((m) => m.userId === u && pred(m)).map((m) => m.unitId));
  const leaderSet = new Set([...opsAfter.filter(isOpsLeader).map((m) => m.userId), ...salesAfter.filter(isSalesLeaderPos).map((m) => m.userId), ...managers]);

  const checkMembers = (
    kind: 'opsMembers' | 'salesMembers',
    wanted: string[],
    current: string[],
    before: UnitMember[],
    after: UnitMember[],
    leads: (m: UnitMember) => boolean,
    may: (u: string, teams: string[]) => boolean,
    label: string,
  ): string[] => {
    const level = rights.can[kind];
    const fits = (u: string) => after.some((m) => m.userId === u && !leads(m));
    const d = diff(
      current,
      wanted.filter((u) => !leaderSet.has(u) || current.includes(u)),
    );
    for (const u of d.added) {
      if (u === me) throw deny("You can't add yourself here");
      if (level === 'none' || !may(u, teamsIn(after, u))) throw deny(`You can't add ${label} outside your own teams`);
      if (!fits(u)) throw new AppError(422, `Someone in ${label} is not in a chosen team`);
    }
    for (const u of d.removed) {
      if (u === me) throw deny("You can't remove yourself from this chat");
      // Taken out with a team or a manager: the team change was already checked.
      if (!fits(u)) continue;
      if (level === 'none' || !may(u, teamsIn(before, u))) throw deny(`You can't remove ${label} of another team`);
    }
    // Hand-picked people who no longer fit (their team left) are dropped.
    return wanted.filter((u) => fits(u) && !leaderSet.has(u));
  };

  const opsMembers = checkMembers(
    'opsMembers',
    want.opsMembers,
    manual('TEAM_MEMBER').map((r) => r.userId),
    opsBefore,
    opsAfter,
    isOpsLeader,
    rights.opsMember,
    'Operations members',
  );
  const salesMembers = checkMembers(
    'salesMembers',
    want.salesMembers,
    manual('SALES_MEMBER').map((r) => r.userId),
    salesBefore,
    salesAfter,
    isSalesLeaderPos,
    rights.salesMember,
    'Sales members',
  );

  // ---- 5. People from other teams
  const curOthers = manual('OTHER_TEAM');
  const dOthers = diff(
    curOthers.map((r) => r.userId),
    want.others,
  );
  // New people from other teams are no longer accepted (also from old app builds).
  // People already linked this way stay until removed.
  if (dOthers.added.length) throw new AppError(400, 'People from other teams can no longer be added. Add their team instead.');
  if (dOthers.removed.length) {
    const opsAll = await unitMembers(unitsOfKind(ctx.tree, 'OPERATION'));
    for (const u of dOthers.removed) {
      if (u === me) throw deny("You can't remove yourself from this chat");
      const row = curOthers.find((r) => r.userId === u)!;
      if (!rights.other(u, row.addedById, teamsIn(opsAll, u))) throw deny("You can't remove this person. Another manager added them.");
    }
  }
  const others = want.others.filter((u) => !leaderSet.has(u) && !opsMembers.includes(u) && !salesMembers.includes(u));

  // ---- 6. The member rows after the save (one row per person; the first reason wins)
  const desired = new Map<string, DcMemberReason>();
  const put = (u: string | null | undefined, reason: DcMemberReason) => {
    if (u && !desired.has(u)) desired.set(u, reason);
  };
  for (const m of managers) put(m, 'OPS_MANAGER');
  for (const m of opsAfter.filter(isOpsLeader)) put(m.userId, 'TEAM_LEADER');
  for (const m of salesAfter.filter(isSalesLeaderPos)) put(m.userId, 'SALES_LEADER');
  for (const u of opsMembers) put(u, 'TEAM_MEMBER');
  for (const u of others) put(u, 'OTHER_TEAM');
  for (const u of salesMembers) put(u, 'SALES_MEMBER');
  // Deactivated users and Super Admins are never member rows.
  const desiredPeople = await peopleById([...desired.keys()]);
  for (const u of [...desired.keys()]) {
    const p = desiredPeople.get(u);
    if (!p || !p.active || p.systemRole === 'SUPER_ADMIN') desired.delete(u);
  }
  if (st.rows.some((r) => r.userId === me) && !desired.has(me)) throw deny("You can't remove yourself from this chat");

  // ---- 6b. Contact details (ADR 0145), checked against the people after this save.
  const viewersAfter = await loadDcViewers(prisma, [...desired.keys()], ctx.tree);
  const eligibleAfter = new Map(
    contactCandidates({
      rows: [...desired].map(([userId, reason]) => ({ userId, reason })),
      opsPeople: opsAfter,
      salesPeople: salesAfter,
      viewers: viewersAfter,
    })
      .filter((c) => c.kind !== 'BY_ROLE')
      .map((c) => [c.userId, c] as const),
  );
  // Grants of people who are no longer eligible (left the chat, team removed) always go.
  const keptGrants = st.grants.filter((u) => eligibleAfter.has(u));
  let grants = keptGrants;
  if (body.contactIds !== undefined) {
    const wanted = uniq(body.contactIds);
    // A current grant whose person stops being eligible in this save is dropped quietly; anyone else must be eligible.
    if (wanted.some((u) => !eligibleAfter.has(u) && !st.grants.includes(u))) {
      throw new AppError(400, 'Only people from the teams chosen above can be given access.');
    }
    grants = wanted.filter((u) => eligibleAfter.has(u));
    const dc = diff(keptGrants, grants);
    const crights = contactRightsOf(rights.role, ctx.roles);
    for (const u of [...dc.added, ...dc.removed]) {
      if (!crights.may(eligibleAfter.get(u)!)) throw deny("You can't change who sees the contact details for this person");
    }
  }
  const grantsAdded = grants.filter((u) => !st.grants.includes(u));
  const grantsTaken = st.grants.filter((u) => eligibleAfter.has(u) && !grants.includes(u));
  const grantsLapsed = st.grants.filter((u) => !eligibleAfter.has(u));

  // ---- 7. Save
  const now = new Date();
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM dc_clients WHERE id = ${clientId}::uuid FOR UPDATE`;
    const fresh = await loadState(tx, clientId);
    if (fresh.version !== st.version) throw new AppError(409, STALE, '', 'STALE_VERSION');

    const activeBy = new Map(fresh.rows.map((r) => [r.userId, r]));
    const added: string[] = [];
    const removed = fresh.rows.filter((r) => !desired.has(r.userId)).map((r) => r.userId);
    if (removed.length)
      await tx.dcMember.updateMany({
        where: { clientId, userId: { in: removed }, leftAt: null },
        data: { leftAt: now, unreadCount: 0 },
      });
    for (const [userId, reason] of desired) {
      const source = AUTO_REASONS.has(reason) ? ('AUTO' as const) : ('MANUAL' as const);
      const cur = activeBy.get(userId);
      if (cur && cur.reason === reason && cur.source === source) continue;
      const data = {
        side: SIDE[reason],
        source,
        reason,
        addedById: me,
        leftAt: null,
      };
      if (cur) {
        await tx.dcMember.update({
          where: { clientId_userId: { clientId, userId } },
          data: { side: data.side, source, reason },
        });
      } else {
        await tx.dcMember.upsert({
          where: { clientId_userId: { clientId, userId } },
          create: { clientId, userId, ...data, joinedAt: now },
          update: { ...data, joinedAt: now, unreadCount: 0 },
        });
        added.push(userId);
      }
    }

    const linksChanged = {
      managers: diff(cur.managers, managers),
      opsTeams: diff(cur.opsTeams, opsTeams),
      salesTeams: diff(cur.salesTeams, salesTeams),
    };
    await writeLinks(tx, clientId, { managers, opsTeams, salesTeams });
    const single = {
      opsManagerId: managers[0] ?? null,
      teamId: opsTeams[0] ?? null,
      salesTeamId: salesTeams[0] ?? null,
    };
    const becomesActive = c.status === 'UNASSIGNED' && !!(single.opsManagerId || single.teamId || single.salesTeamId);
    await tx.directClient.update({
      where: { id: clientId },
      data: { ...single, ...(becomesActive ? { status: 'ACTIVE' } : {}) },
    });

    const client = await tx.directClient.findUniqueOrThrow({
      where: { id: clientId },
      select: { id: true, name: true, projectName: true },
    });
    const anyChange = added.length || removed.length || Object.values(linksChanged).some((d) => d.added.length || d.removed.length);
    if (anyChange) {
      await tx.dcAuditLog.create({
        data: {
          clientId,
          actorId: me,
          action: 'PEOPLE_CHANGED',
          changes: { ...linksChanged, members: { added, removed } },
        },
      });
    }
    await dropContactGrants(tx, { clientIds: [clientId], userIds: grantsLapsed }, me, 'no longer eligible');
    await dropContactGrants(tx, { clientIds: [clientId], userIds: grantsTaken }, me, 'panel');
    await addContactGrants(tx, clientId, grantsAdded, me);
    await grantChatAccess(tx, added, me, client);
    const notice = await notifyDc(
      tx,
      added.filter((u) => u !== me),
      DC_NOTICE.ADDED_TO_CHAT,
      client,
    );
    return { notice, removed };
  });

  await result.notice.publish();
  await publishDcRemoved(prisma, clientId, result.removed);
  await publishDcClient(prisma, clientId, result.removed);
  return build(ctx, await loadState(prisma, clientId));
};
