import { namesUnknownTeam } from '../Work/work.orderTeam';
import type { Prisma } from '../../../generated/prisma/client';
import { assigneesSelect } from '../Work/work.assignees';

// T-290 / ADR 0060 §6.1: a ticket stores its side and its profile or order, never a person. The owner is worked out
// here, every time it is needed, so a take over or a reassign moves open tickets with no update to the table.
//
//   SALES      the user of the open hold on the profile, else the Head (Sales Lead) of the profile's Sales team
//   OPERATION  the order's members (ADR 0155: every one of them), else the Head (Ops Lead) of the order's team
//
// The order's team is its Delivered By team, else the project's Operation team. T-292 (assignment) and T-297 (the
// Lead's backup while the Lead is away) extend `opsLeadsOf`; nothing else needs to change.

type Db = Pick<Prisma.TransactionClient, 'profileHold' | 'membership' | 'leadBackup' | 'orgUnit' | 'ticket'>;

export type OwnerVia = 'HOLDER' | 'SALES_LEAD' | 'ASSIGNEE' | 'OPS_LEAD' | 'OPS_MANAGER';
export type TicketOwner = {
  userId: string | null;
  /** ADR 0099: everyone who owns it. More than one when it waits on a Sales team with several leaders, or (ADR 0155) on an order with several members. */
  userIds: string[];
  name: string | null;
  via: OwnerVia;
  /** The team whose Lead stands behind the ticket (Sales team or Operation team); null when none is known. */
  teamId: string | null;
  /** v4 UI wording 3.2: "Owner: <name>", "Owner: Sales Lead · nobody holds <profile>", "Owner: Ops Lead · not assigned". */
  line: string;
};

/** What the owner function reads from a ticket row. Spread into a `ticket.findMany` select. */
export const ownerSelect = {
  id: true,
  type: true,
  ownerSide: true,
  profileId: true,
  profile: { select: { name: true, salesTeamId: true } },
  order: { select: { assigneeId: true, deliveredByTeamId: true, assignee: { select: { fullName: true } }, assignees: assigneesSelect } },
  project: { select: { teamId: true, extraTeams: { orderBy: { createdAt: 'asc' }, select: { teamId: true } } } },
} as const;
/** ADR 0142 follow-up: `extraTeams` may be left out by a caller with its own project select; it is then read here. */
export type OwnerInput = Omit<Prisma.TicketGetPayload<{ select: typeof ownerSelect }>, 'project'> & {
  project: { teamId: string | null; extraTeams?: { teamId: string }[] };
};

/**
 * v4 data model (tickets): New order not assigned and QC waiting are the Lead's work, so their owner is always an Ops
 * Lead, or the backup standing in while the Lead is away, whoever the assignee is. ADR 0142 follow-up: New order not
 * assigned waits on the Lead of the order's (main) team; QC waiting on the Lead of the assignee's team.
 */
export const LEAD_OWNED_TYPES: ReadonlySet<string> = new Set(['NEW_ORDER_UNASSIGNED', 'QC_WAITING']);
const leadOwned = (t: { type?: string | null }) => !!t.type && LEAD_OWNED_TYPES.has(t.type);

/** The team that owns an Operation-side ticket. */
/**
 * The Operation team that works a thread: its current order's Delivered By team, else the project's team. 2026-12-14
 * (corner case): once the current order is Delivered or Done, the project's own team counts, so after a team change
 * the new team acts on it and the old team does not. A caller that reads `deliveredBy` acts on the order itself, and an
 * order that names an unknown team then has none (work.orderTeam.ts); a thread or an issue leaves it out, so messages
 * and issues always reach the project's team.
 */
export const opsTeamOf = (t: { order?: { deliveredByTeamId: string | null; deliveredBy?: string | null; opsStage?: string | null } | null; project: { teamId: string | null } }): string | null =>
  t.order && namesUnknownTeam(t.order)
    ? null
    : t.order?.opsStage === 'DELIVERED' || t.order?.opsStage === 'DONE'
    ? (t.project.teamId ?? t.order.deliveredByTeamId ?? null)
    : (t.order?.deliveredByTeamId ?? t.project.teamId ?? null);

type Person = { id: string; fullName: string };

/**
 * One order to place: its own team (`opsTeamOf`), the project's main and extra teams, and its assignee. ADR 0155:
 * `assigneeIds` lists every member, earliest first; left out, the single `assigneeId` stands for them.
 */
export type AssigneeTeamInput = { base: string | null; mainTeamId: string | null; extraTeamIds: string[]; assigneeId: string | null; assigneeIds?: string[] };

/** ADR 0155: the member ids of an order, earliest first, from its `assignees` rows when read, else its single assignee. */
export const memberIdsOf = (o: { assigneeId?: string | null; assignees?: { userId: string }[] } | null | undefined): string[] =>
  !o ? [] : o.assignees ? o.assignees.map((a) => a.userId) : o.assigneeId ? [o.assigneeId] : [];

const inputIds = (r: AssigneeTeamInput): string[] => r.assigneeIds ?? (r.assigneeId ? [r.assigneeId] : []);

/**
 * ADR 0142 follow-up: the Operation team of the order's assignee among the project's teams. The order's own team
 * (`opsTeamOf`) wins when the assignee is in it, or when nobody is assigned, the order names an unknown team (null) or
 * the project has no extra team; otherwise the first extra team (oldest first) the assignee belongs to; otherwise the
 * order's own team, so the main team's Lead is the fallback. One membership query for the whole list.
 */
export const assigneeTeamsOf = async (db: Pick<Db, 'membership'>, rows: AssigneeTeamInput[]): Promise<(string | null)[]> => {
  const candidatesOf = (r: AssigneeTeamInput): string[] =>
    !r.base || inputIds(r).length === 0 || !r.mainTeamId ? [] : [...new Set([r.base, ...r.extraTeamIds.filter((t) => t !== r.mainTeamId)])];
  const open = rows.filter((r) => candidatesOf(r).length > 1);
  if (open.length === 0) return rows.map((r) => r.base);
  const members = await db.membership.findMany({
    where: { userId: { in: [...new Set(open.flatMap(inputIds))] }, unitId: { in: [...new Set(open.flatMap(candidatesOf))] } },
    select: { userId: true, unitId: true },
  });
  const inTeam = new Set(members.map((m) => `${m.unitId}:${m.userId}`));
  return rows.map((r) => {
    const c = candidatesOf(r);
    if (c.length < 2) return r.base;
    // ADR 0155: the first of these teams any member belongs to, so the order's own team still wins when a member is in it.
    const ids = inputIds(r);
    return c.find((t) => ids.some((u) => inTeam.has(`${t}:${u}`))) ?? r.base;
  });
};

/** The same for one order. */
export const assigneeTeamOf = async (db: Pick<Db, 'membership'>, r: AssigneeTeamInput): Promise<string | null> => (await assigneeTeamsOf(db, [r]))[0];

/** Every active Head of each team, by team id, the oldest membership first. Only a Sales team has more than one (ADR 0099). */
const allHeadsOf = async (db: Pick<Db, 'membership'>, teamIds: string[]): Promise<Map<string, Person[]>> => {
  const ids = [...new Set(teamIds)];
  if (ids.length === 0) return new Map();
  const rows = await db.membership.findMany({
    where: { unitId: { in: ids }, position: 'HEAD', user: { accountStatus: 'ACTIVE', deletedAt: null } },
    select: { unitId: true, user: { select: { id: true, fullName: true } } },
    orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }],
  });
  const out = new Map<string, Person[]>();
  for (const r of rows) out.set(r.unitId, [...(out.get(r.unitId) ?? []), r.user]);
  return out;
};

/** The active Head of each unit that has one leader: an Operation team or a service line. */
const headsOf = async (db: Pick<Db, 'membership'>, teamIds: string[]): Promise<Map<string, Person>> =>
  new Map([...(await allHeadsOf(db, teamIds))].map(([id, people]) => [id, people[0]]));

/**
 * T-325 / ADR 0068 §7: the Operation Manager of each team: the Head of the service line above it (the first service
 * line on the way up). Teams with none are absent from the map.
 */
export const lineHeadsOf = async (db: Pick<Db, 'orgUnit' | 'membership'>, teamIds: string[]): Promise<Map<string, Person>> => {
  const lineOf = new Map<string, string>();
  let pending = [...new Set(teamIds)].map((t) => ({ team: t, at: t }));
  for (let hop = 0; hop < 4 && pending.length; hop++) {
    const rows = await db.orgUnit.findMany({ where: { id: { in: [...new Set(pending.map((p) => p.at))] } }, select: { id: true, parent: { select: { id: true, type: true } } } });
    const parentOf = new Map(rows.map((r) => [r.id, r.parent]));
    const next: typeof pending = [];
    for (const p of pending) {
      const parent = parentOf.get(p.at);
      if (!parent) continue;
      if (parent.type === 'SERVICE_LINE') lineOf.set(p.team, parent.id);
      else next.push({ team: p.team, at: parent.id });
    }
    pending = next;
  }
  const heads = await headsOf(db, [...lineOf.values()]);
  const out = new Map<string, Person>();
  for (const [team, line] of lineOf) {
    const h = heads.get(line);
    if (h) out.set(team, h);
  }
  return out;
};

/** ADR 0099: every leader of each Sales team. Teams with none are absent from the map. */
export const salesLeadsOf = (db: Db, teamIds: string[]) => allHeadsOf(db, teamIds);

/** Today in Asia/Dhaka (UTC+6, no daylight saving), as a `@db.Date` column stores it. */
export const dhakaDay = (now: Date = new Date()): Date => new Date(`${new Date(now.getTime() + 6 * 60 * 60 * 1000).toISOString().slice(0, 10)}T00:00:00.000Z`);

/**
 * T-297 / ADR 0060 §4: the backup standing in for each team's Lead on `now` (Asia/Dhaka day). A `lead_backups` row
 * covers the day when awayFrom <= day <= awayTo; the backup must still be active and in the team. When two rows cover
 * the day the newest wins. Teams with no covering row are absent from the map.
 */
export const awayBackupsOf = async (db: Pick<Db, 'leadBackup' | 'membership'>, teamIds: string[], now: Date = new Date()): Promise<Map<string, Person>> => {
  const ids = [...new Set(teamIds)];
  if (ids.length === 0) return new Map();
  const day = dhakaDay(now);
  const rows = await db.leadBackup.findMany({
    where: { teamId: { in: ids }, awayFrom: { lte: day }, awayTo: { gte: day }, backupUser: { accountStatus: 'ACTIVE', deletedAt: null } },
    select: { teamId: true, backupUser: { select: { id: true, fullName: true } } },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
  });
  if (rows.length === 0) return new Map();
  const members = await db.membership.findMany({
    where: { unitId: { in: [...new Set(rows.map((r) => r.teamId))] }, userId: { in: [...new Set(rows.map((r) => r.backupUser.id))] } },
    select: { unitId: true, userId: true },
  });
  const inTeam = new Set(members.map((m) => `${m.unitId}:${m.userId}`));
  const out = new Map<string, Person>();
  for (const r of rows) if (!out.has(r.teamId) && inTeam.has(`${r.teamId}:${r.backupUser.id}`)) out.set(r.teamId, r.backupUser);
  return out;
};

/**
 * The Ops Lead of each Operation team: its Head. T-292: an Operation ticket's owner is the order's assignee and only
 * falls back to this Lead when the order has none (`ownersOf`), so a reassign moves open tickets with no row update.
 * T-297: while the Lead is away (a `lead_backups` row covers today), the backup stands in, so new-order, "not
 * assigned" and QC routing follow with no other change.
 */
export const opsLeadsOf = async (db: Db, teamIds: string[], now: Date = new Date()): Promise<Map<string, Person>> => {
  const [heads, away] = await Promise.all([headsOf(db, teamIds), awayBackupsOf(db, teamIds, now)]);
  for (const [teamId, backup] of away) heads.set(teamId, backup);
  return heads;
};

/**
 * T-297: "the Lead's backup" for escalations. The away backup while a row covers today; otherwise the team's Deputy
 * (the oldest active one); otherwise the Head, so the escalation is never lost.
 */
export const leadBackupsOf = async (db: Db, teamIds: string[], now: Date = new Date()): Promise<Map<string, Person>> => {
  const ids = [...new Set(teamIds)];
  if (ids.length === 0) return new Map();
  const [away, heads, deputies] = await Promise.all([
    awayBackupsOf(db, ids, now),
    headsOf(db, ids),
    db.membership.findMany({
      where: { unitId: { in: ids }, position: 'DEPUTY', user: { accountStatus: 'ACTIVE', deletedAt: null } },
      select: { unitId: true, user: { select: { id: true, fullName: true } } },
      orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }],
    }),
  ]);
  const deputyOf = new Map<string, Person>();
  for (const d of deputies) if (!deputyOf.has(d.unitId)) deputyOf.set(d.unitId, d.user);
  const out = new Map<string, Person>();
  for (const id of ids) {
    const p = away.get(id) ?? deputyOf.get(id) ?? heads.get(id);
    if (p) out.set(id, p);
  }
  return out;
};

/** What `opsTicketTeamsOf` reads from a ticket. */
export type OpsTeamInput = {
  id: string;
  ownerSide: string;
  type: string;
  order: { assigneeId: string | null; assignees?: { userId: string }[]; deliveredByTeamId: string | null; deliveredBy?: string | null; opsStage?: string | null } | null;
  project: { teamId: string | null; extraTeams?: { teamId: string }[] };
};

/**
 * ADR 0142 follow-up: the Operation team behind each Operation ticket, by ticket id. New order not assigned stays with
 * the order's own team (`opsTeamOf`, the main team), so "not assigned" reaches the main team's Lead only. A ticket
 * about one person's work (QC waiting, or any ticket on an assigned order) sits with that person's team among the
 * project's teams (`assigneeTeamsOf`). 2026-12-30: so does an escalation on an assigned order, so it reaches the
 * Operation Manager of that person's team's service line; with no assignee it stays with the main team's line.
 */
export const opsTicketTeamsOf = async (db: Pick<Db, 'membership' | 'ticket'>, tickets: OpsTeamInput[]): Promise<Map<string, string | null>> => {
  const personal = (t: OpsTeamInput) => t.ownerSide === 'OPERATION' && t.type !== 'NEW_ORDER_UNASSIGNED' && memberIdsOf(t.order).length > 0 && !!t.project.teamId;
  const missing = tickets.filter((t) => personal(t) && !t.project.extraTeams).map((t) => t.id);
  const read = missing.length
    ? new Map(
        (await db.ticket.findMany({ where: { id: { in: missing } }, select: { id: true, project: { select: { extraTeams: { orderBy: { createdAt: 'asc' }, select: { teamId: true } } } } } })).map((r) => [
          r.id,
          r.project.extraTeams.map((e) => e.teamId),
        ]),
      )
    : new Map<string, string[]>();
  const list = tickets.filter(personal);
  const teams = await assigneeTeamsOf(
    db,
    list.map((t) => ({ base: opsTeamOf(t), mainTeamId: t.project.teamId, extraTeamIds: t.project.extraTeams?.map((e) => e.teamId) ?? read.get(t.id) ?? [], assigneeId: t.order?.assigneeId ?? null, assigneeIds: memberIdsOf(t.order) })),
  );
  const out = new Map<string, string | null>(tickets.map((t) => [t.id, opsTeamOf(t)]));
  list.forEach((t, i) => out.set(t.id, teams[i]));
  return out;
};

/** ADR 0155: an order's members with their names, earliest first; the single assignee when the rows were not read. */
const toMembers = (o: OwnerInput['order'] & object): { id: string; name: string | null }[] => {
  const rows = (o as { assignees?: { userId: string; user: { fullName: string } }[] }).assignees;
  if (rows) return rows.map((r) => ({ id: r.userId, name: r.user.fullName }));
  return o.assigneeId ? [{ id: o.assigneeId, name: o.assignee?.fullName ?? null }] : [];
};

/** The owner of each ticket, by ticket id. Reads holds and Leads in one query each. */
export const ownersOf = async (db: Db, tickets: OwnerInput[]): Promise<Map<string, TicketOwner>> => {
  const sales = tickets.filter((t) => t.ownerSide === 'SALES');
  const ops = tickets.filter((t) => t.ownerSide === 'OPERATION');
  const profileIds = [...new Set(sales.map((t) => t.profileId).filter((x): x is string => !!x))];
  const holds = profileIds.length
    ? await db.profileHold.findMany({ where: { profileId: { in: profileIds }, endedAt: null }, select: { profileId: true, user: { select: { id: true, fullName: true } } } })
    : [];
  const holderOf = new Map(holds.map((h) => [h.profileId, h.user]));
  const salesTeams = sales.filter((t) => !(t.profileId && holderOf.has(t.profileId))).map((t) => t.profile?.salesTeamId).filter((x): x is string => !!x);
  const escalations = ops.filter((t) => t.type === 'ESCALATION');
  const teamOf = await opsTicketTeamsOf(db, ops);
  const opsTeams = ops.filter((t) => t.type !== 'ESCALATION' && (leadOwned(t) || memberIdsOf(t.order).length === 0)).map((t) => teamOf.get(t.id)).filter((x): x is string => !!x);
  const [salesLeads, opsLeads, managers] = await Promise.all([
    salesLeadsOf(db, salesTeams),
    opsLeadsOf(db, opsTeams),
    escalations.length ? lineHeadsOf(db, escalations.map((t) => teamOf.get(t.id)).filter((x): x is string => !!x)) : Promise.resolve(new Map<string, Person>()),
  ]);

  const out = new Map<string, TicketOwner>();
  for (const t of sales) {
    const teamId = t.profile?.salesTeamId ?? null;
    const holder = t.profileId ? holderOf.get(t.profileId) : undefined;
    if (holder) {
      out.set(t.id, { userId: holder.id, userIds: [holder.id], name: holder.fullName, via: 'HOLDER', teamId, line: `Owner: ${holder.fullName}` });
      continue;
    }
    const leads = (teamId ? salesLeads.get(teamId) : undefined) ?? [];
    const profile = t.profile?.name ?? 'the profile';
    out.set(t.id, { userId: leads[0]?.id ?? null, userIds: leads.map((l) => l.id), name: leads.map((l) => l.fullName).join(', ') || null, via: 'SALES_LEAD', teamId, line: `Owner: Sales Lead · nobody holds ${profile}` });
  }
  for (const t of ops) {
    const teamId = teamOf.get(t.id) ?? null;
    // T-325: an escalation waits on the Operation Manager of the team's service line: the assignee's team among the
    // project's teams, else (no assignee) the order's own team.
    if (t.type === 'ESCALATION') {
      const m = teamId ? managers.get(teamId) : undefined;
      out.set(t.id, { userId: m?.id ?? null, userIds: m ? [m.id] : [], name: m?.fullName ?? null, via: 'OPS_MANAGER', teamId, line: `Owner: ${m?.fullName ?? 'Operation Manager'}` });
      continue;
    }
    if (leadOwned(t)) {
      const lead = teamId ? opsLeads.get(teamId) : undefined;
      out.set(t.id, { userId: lead?.id ?? null, userIds: lead ? [lead.id] : [], name: lead?.fullName ?? null, via: 'OPS_LEAD', teamId, line: t.type === 'NEW_ORDER_UNASSIGNED' ? 'Owner: Ops Lead · not assigned' : `Owner: ${lead?.fullName ?? 'Ops Lead'}` });
      continue;
    }
    // ADR 0155: every member of the order owns it, earliest first.
    const members = t.order ? toMembers(t.order) : [];
    if (members.length > 0) {
      const name = members.map((m) => m.name).filter((n): n is string => !!n).join(', ') || null;
      out.set(t.id, { userId: members[0].id, userIds: members.map((m) => m.id), name, via: 'ASSIGNEE', teamId, line: `Owner: ${name ?? 'assignee'}` });
      continue;
    }
    const lead = teamId ? opsLeads.get(teamId) : undefined;
    out.set(t.id, { userId: lead?.id ?? null, userIds: lead ? [lead.id] : [], name: lead?.fullName ?? null, via: 'OPS_LEAD', teamId, line: 'Owner: Ops Lead · not assigned' });
  }
  return out;
};

/** The owner of one ticket. */
export const ownerOf = async (db: Db, ticket: OwnerInput): Promise<TicketOwner> => (await ownersOf(db, [ticket])).get(ticket.id)!;
