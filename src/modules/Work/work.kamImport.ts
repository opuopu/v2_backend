import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import type { ColumnMap, HeaderResult } from '../../lib/google/headers';
import { findHeaders } from '../../lib/google/headers';
import { readSheetTab } from '../../lib/google/readTab';
import { SheetNotSharedError } from '../../lib/google/sheetsClient';
import { prisma } from '../../lib/prisma';
import { getOrgTree } from '../../authz/orgTree';
import { isSuperAdmin, isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { syncProjectGroupSafely } from '../Conversation/projectGroup';
import { linkIssues } from '../Issue/issue.link';
import { postSystemMessage } from '../Message/systemMessage';
import { queueFanout } from '../Notification/notification.fanout';
import { ensureKnownProfile, kamProjectData, loadLookups, loadProfiles, newProjectNotice, shownProfile, type ProfileLookups } from '../Sync/kam.create';
import { normaliseProfileName } from '../../lib/profileName';
import { holdNewProfile } from '../Shift/shiftSession.service';
import { latestStatus, type KeyRow, withBlanksFilled } from '../Sync/kam.plan';
import { mirrorTabOf, refreshMirrorSafely } from '../Sync/kam.mirror';
import { parseRow, type Lookups } from '../Sync/kam.row';
import { SYNC_LOCK_KEY } from '../Sync/kam.sync';
import { projectKeyOf, projectName } from '../Sync/project.name';
import { workScope } from './work.access';
import { isPlainSales, namedProfilesWhere, NOT_HELD_PLAIN, PROFILE_NOT_HELD } from './work.holding';
import { projectNotice, type WorkNoticeInput } from './work.notify';
import { NO_SHEET_LINE } from '../Sync/kam.teamOwner';
import { createImportOrders, missingOf as missingOfRow, orderGroupsOf, syncProjectOrders, syncProjectSelect, type Group as OrderGroup } from './work.orderSync';
import { isClosedStatus, normaliseOrderKey, normaliseOrderNumber, orderKeyOf } from './work.orders';
import { holdBack, type Held } from './work.tips';
import { deletedOrders } from './work.deleteThread';
import { teamThread } from './work.thread';
import { addPlaced, addSkipped, emptyImportLog, logImportRun, type ImportLog } from '../Sync/sync.importLog';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';

// ADR 0058 §1: Sales imports a project from the current KAM tab by Client User ID + Profile. Nothing is created
// from the sheet any other way.

export const KAM_DOWN = 'KAM sheet not reachable, try again later.';
export const NO_TAB = 'No KAM sheet is set for this month yet.';
const SALES_ONLY = 'Only Sales can import from KAM';
/** ADR 0127: a name held by a hidden profile is not made again. */
export const PROFILE_HIDDEN = 'This profile is hidden in the portal. Ask an admin to show it again.';
const NOT_IN_SHEET = "No row in this month's KAM sheet has this Client User ID and profile.";
export const OTHER_TEAM = 'This profile belongs to another team. Only its own team can import it.';

export const kamImportQuerySchema = z.object({ clientUserId: z.string().trim().min(1, 'Enter the Client User ID').max(200) });
export const kamImportBodySchema = z
  .object({
    clientUserId: z.string().trim().min(1, 'Enter the Client User ID').max(200),
    profileName: z.string().trim().min(1, 'Pick a profile').max(200),
  })
  .strict();
export type KamImportBody = z.infer<typeof kamImportBodySchema>;

type Source = { id: string; spreadsheetId: string; tabName: string };

/** Where the current tab comes from. Tests replace these. */
export const kamSheet = {
  readTab: (spreadsheetId: string, tabName: string): Promise<string[][]> => readSheetTab(spreadsheetId, tabName),
  currentSource: (): Promise<Source | null> =>
    prisma.sheetSource.findFirst({ where: { isCurrent: true }, select: { id: true, spreadsheetId: true, tabName: true } }),
};

export type CurrentTab = { source: Source; rows: string[][]; headers: Extract<HeaderResult, { ok: true }> };

/** The current month's tab: 409 when none is registered, 503 when it cannot be read. Writes nothing. */
export const readCurrentTab = async (): Promise<CurrentTab> => {
  const source = await kamSheet.currentSource();
  if (!source) throw new AppError(409, NO_TAB);
  let rows: string[][];
  try {
    rows = await kamSheet.readTab(source.spreadsheetId, source.tabName);
  } catch (err) {
    console.error('Reading the KAM sheet failed', (err as Error).message);
    // ADR 0117: a sheet that is not shared says so, with the address to share it with.
    throw new AppError(503, err instanceof SheetNotSharedError ? err.message : KAM_DOWN);
  }
  const headers = findHeaders(rows[0] ?? []);
  if (!headers.ok) throw new AppError(503, KAM_DOWN);
  return { source, rows, headers };
};

export type KamGroup = { key: string; rows: KeyRow[]; latest: KeyRow };

/** Rows of the tab that `match`, grouped by Client User ID + Profile (ADR 0035), in sheet order. */
export const groupsOf = (tab: CurrentTab, lookups: Lookups, match: (r: { clientUserId: string; projectKey: string }) => boolean): KamGroup[] =>
  groupRows(
    tab.rows.slice(1).map((raw, i) => ({ raw, sheetRow: i + 2 })),
    tab.headers.columns,
    lookups,
    match,
  );

/** The same grouping over rows that carry their own sheet row number (the KAM mirror, ADR 0060 §3.2). */
export const groupRows = (
  rows: { raw: string[]; sheetRow: number }[],
  columns: ColumnMap,
  lookups: Lookups,
  match: (r: { clientUserId: string; projectKey: string }) => boolean,
): KamGroup[] => {
  const byKey = new Map<string, KeyRow[]>();
  for (const { raw, sheetRow } of rows) {
    const parsed = parseRow(raw, columns, lookups);
    if (parsed.kind !== 'row' || !match(parsed.row)) continue;
    byKey.set(parsed.row.projectKey, [...(byKey.get(parsed.row.projectKey) ?? []), { row: parsed.row, sheetRow }]);
  }
  return [...byKey].map(([key, list]) => ({ key, rows: list, latest: latestRow(list) }));
};

/** ADR 0076: a search that misses the mirror reads the sheet at most once in this window, for all users. */
export const LIVE_MISS_WINDOW_MS = 20_000;
let lastLiveMissRead = 0;
/** Tests only: forget the last live read. */
export const resetLiveMissRead = () => {
  lastLiveMissRead = 0;
};

/**
 * ADR 0060 §3.2: search reads the KAM mirror, not the sheet. The sheet is read, and the mirror filled from it, when
 * the mirror holds nothing for the current tab yet, or (ADR 0076) when it holds no row for this Client User ID: a row
 * just typed into the sheet is then found at once instead of after the next 5-minute status run. Misses share one
 * live read per LIVE_MISS_WINDOW_MS, so repeated searches for an ID that is not in the sheet stay cheap.
 */
const mirrorRowsFor = async (clientUserId: string) => {
  const source = await kamSheet.currentSource();
  if (!source) throw new AppError(409, NO_TAB);
  const find = () =>
    prisma.kamRow.findMany({
      where: { sourceId: source.id, clientUserId: { equals: clientUserId, mode: 'insensitive' } },
      select: { sheetRow: true, values: true },
    });
  const empty = (await prisma.kamRow.count({ where: { sourceId: source.id } })) === 0;
  let found = empty ? [] : await find();
  const now = Date.now();
  if (empty) {
    const tab = await readCurrentTab();
    await refreshMirrorSafely(tab.source.id, tab.rows, tab.headers.columns);
    found = await find();
  } else if (found.length === 0 && now - lastLiveMissRead >= LIVE_MISS_WINDOW_MS) {
    lastLiveMissRead = now;
    try {
      const tab = await readCurrentTab();
      await refreshMirrorSafely(tab.source.id, tab.rows, tab.headers.columns);
      found = await find();
    } catch {
      // The sheet is down: answer from the mirror as before (ADR 0060 §3.2).
    }
  }
  return mirrorTabOf(found);
};

/** The row with the latest Incoming Date; a later sheet row wins a tie, a row with no date loses. */
const latestRow = (rows: KeyRow[]): KeyRow => {
  let best = rows[0];
  let bestAt = Number.NEGATIVE_INFINITY;
  for (const r of rows) {
    const at = r.row.orderDate ? r.row.orderDate.getTime() : Number.NEGATIVE_INFINITY;
    if (at >= bestAt) {
      best = r;
      bestAt = at;
    }
  }
  return best;
};

const missingOf = (g: KamGroup) => missingOfRow(g.latest.row);

export const requireImporter = (actor: Actor, tree: OrgTree) => {
  if (isSuperAdmin(actor)) return;
  if (!isWriter(actor) || workScope(actor, tree).salesTeams.size === 0) throw new AppError(403, SALES_ONLY);
};

/**
 * ADR 0060 (spec Part 3, narrows ADR 0058): a Sales user imports only profiles of a Sales team they act for
 * (Lead or Manager above it, as workScope defines); ADR 0102 §8: a plain member only the profiles they hold now.
 * Super Admin may import any. A profile unknown to the portal (null) is not decided here.
 * Returns the profile IDs among `profileIds` the actor may import.
 */
export const importableProfiles = async (
  db: Pick<Prisma.TransactionClient, 'profile'>,
  actor: Actor,
  tree: OrgTree,
  profileIds: readonly string[],
): Promise<Set<string>> => {
  const ids = [...new Set(profileIds)];
  if (isSuperAdmin(actor)) return new Set(ids);
  const scope = workScope(actor, tree);
  if (ids.length === 0 || scope.salesTeams.size === 0) return new Set();
  const rows = await db.profile.findMany({ where: { AND: [{ id: { in: ids } }, namedProfilesWhere(scope)] }, select: { id: true } });
  return new Set(rows.map((r) => r.id));
};

/** 403 unless the actor may import this profile. An unknown profile (null) passes, except for a plain Sales member: nobody holds it. */
export const requireOwnProfile = async (db: Pick<Prisma.TransactionClient, 'profile'>, actor: Actor, tree: OrgTree, profileId: string | null | undefined) => {
  const scope = workScope(actor, tree);
  if (!profileId) {
    if (isPlainSales(scope)) throw new AppError(403, NOT_HELD_PLAIN, '', PROFILE_NOT_HELD);
    return;
  }
  if ((await importableProfiles(db, actor, tree, [profileId])).has(profileId)) return;
  const own = await db.profile.findFirst({ where: { id: profileId, salesTeamId: { in: [...scope.salesMemberTeams] } }, select: { id: true } });
  throw own ? new AppError(403, NOT_HELD_PLAIN, '', PROFILE_NOT_HELD) : new AppError(403, OTHER_TEAM);
};

/**
 * GET /work/kam-import: one card per Client User ID + Profile group whose Client User ID matches exactly, from the mirror.
 * ADR 0102 §8: a plain Sales member gets cards of held profiles only; `notHeld` counts the rest, with no name.
 */
export const search = async (actor: Actor, tree: OrgTree, q: z.infer<typeof kamImportQuerySchema>) => {
  requireImporter(actor, tree);
  const mirror = await mirrorRowsFor(q.clientUserId);
  if (!mirror) return { rows: [], notHeld: 0, notHeldText: null };
  const wanted = q.clientUserId.toLowerCase();
  const [lookups, profiles] = await Promise.all([loadLookups(), loadProfiles(prisma)]);
  const all = groupRows(mirror.rows, mirror.columns, { ...lookups, profiles: profiles.byKey }, (r) => r.clientUserId.trim().toLowerCase() === wanted);
  // ADR 0060: another Sales team's profile is never shown, neither as a card nor in a count.
  const allowed = await importableProfiles(prisma, actor, tree, all.map((g) => g.latest.row.profileId).filter((x): x is string => !!x));
  const scope = workScope(actor, tree);
  const plain = isPlainSales(scope);
  // ADR 0127: a profile the portal does not have is nobody's, so a plain member sees it too (adding it makes it on
  // their team); a name of a hidden profile stays hidden from them.
  const hiddenName = (g: KamGroup) => profiles.inactiveKeys.has(normaliseProfileName(g.latest.row.profileName));
  const groups = all.filter((g) => (g.latest.row.profileId ? allowed.has(g.latest.row.profileId) : !plain || !hiddenName(g)));
  const refused = all.map((g) => g.latest.row.profileId).filter((x): x is string => !!x && !allowed.has(x));
  const ownTeam = new Set(
    refused.length ? (await prisma.profile.findMany({ where: { id: { in: refused }, salesTeamId: { in: [...scope.salesMemberTeams] } }, select: { id: true } })).map((p) => p.id) : [],
  );
  const notHeld = all.filter((g) => (g.latest.row.profileId ? ownTeam.has(g.latest.row.profileId) : plain && hiddenName(g))).length;
  const hidden = { notHeld, notHeldText: notHeld > 0 ? NOT_HELD_PLAIN : null };
  if (groups.length === 0) return { rows: [], ...hidden };
  const shown = shownProfile(profiles);
  const teamIds = [...new Set(groups.map((g) => g.latest.row.team?.teamId).filter((x): x is string => !!x))];
  const [existing, teams] = await Promise.all([
    prisma.project.findMany({
      where: { projectKey: { in: groups.map((g) => g.key) } },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, projectKey: true, team: { select: { name: true } }, orders: { orderBy: { createdAt: 'asc' }, select: { orderKey: true, orderNumber: true } } },
    }),
    prisma.orgUnit.findMany({ where: { id: { in: teamIds } }, select: { id: true, name: true } }),
  ]);
  const teamName = new Map(teams.map((t) => [t.id, t.name]));
  return {
    ...hidden,
    rows: groups.map((g) => {
      const r = g.latest.row;
      const threads = existing.filter((p) => p.projectKey === g.key);
      const found = threads[0];
      const known = new Set(threads.flatMap((p) => p.orders.map((o) => normaliseOrderKey(o.orderKey))));
      const orders = orderGroupsOf(g.rows);
      const numberOf = (o: OrderGroup) => o.merged.latest.orderNumber ?? o.key;
      const fresh = found && known.size > 0 ? orders.filter((o) => !known.has(o.key) && worthAThread(o)) : [];
      // The orders a new thread would take in; with none, the latest one of the sheet.
      const taken = found ? fresh : orders.filter(worthAThread);
      return {
        clientUserId: r.clientUserId,
        profileName: r.profileName,
        profileId: r.profileId,
        profileKnown: r.profileId !== null,
        totalValueCents: r.totalValueCents === null ? null : r.totalValueCents.toString(),
        instructionUrl: r.instructionUrl,
        deliveredBy: r.deliveredBy,
        teamId: r.team?.teamId ?? null,
        teamName: r.team ? (teamName.get(r.team.teamId) ?? null) : null,
        sheetRows: g.rows.map((x) => x.sheetRow),
        rowCount: g.rows.length,
        missing: missingOf(g),
        existing: found ? { id: found.id, name: found.name } : null,
        // T-270, ADR 0106: Order Numbers of this group no thread has yet ("New order" mark, "Create new thread").
        newOrders: fresh.map((o) => ({ orderNumber: numberOf(o), missing: missingOfRow(o.latest) })),
        // ADR 0109: what the New order box shows.
        orderNumbers: taken.length ? taken.map(numberOf) : r.orderNumber ? [r.orderNumber] : [],
        threads: threads.map((p) => ({ id: p.id, name: p.name, team: p.team?.name ?? null, orderNumber: p.orders[0]?.orderNumber ?? null })),
        name: projectName(r.clientUserId, shown(r.profileId, r.profileName), r.totalValueCents),
      };
    }),
  };
};

export type ImportResult = {
  created: boolean;
  project: { id: string; name: string };
  /** ADR 0106: how many threads the client's orders were put in. */
  threads?: number;
};

/** The Portal Bot line (ADR 0058 §1.9). */
export const botLine = (url: string) => `Portal Bot · Instruction Sheet: ${url}`;

type Made = { project: { id: string; name: string }; publish: (() => Promise<void>) | null; teamId: string | null; url: string | null };

/** ADR 0106: every order of this client and profile the portal has, in any of its threads (ADR 0143: normalised keys). */
export const keysInPortal = async (db: Pick<Prisma.TransactionClient, 'order'>, projectKey: string): Promise<Set<string>> =>
  new Set((await db.order.findMany({ where: { project: { projectKey } }, select: { orderKey: true } })).map((o) => normaliseOrderKey(o.orderKey)));

/** A delivered or cancelled order nobody is named for would only wait for a team, so it gets no thread by itself. */
export const worthAThread = (o: OrderGroup): boolean => !isClosedStatus(o.merged.status ?? 'WIP') || !!o.latest.team;

/** What a thread takes from the client's other rows: the person and the profile, never another order's sheet or money. */
const SHARED = ['profileId', 'salesPersonId', 'salesEmployeeId', 'salesTeamText'] as const;

/** Creates one thread (a project) with these orders of the group, inside the caller's transaction (under the KAM lock). */
const createThread = async (
  tx: Prisma.TransactionClient,
  tree: OrgTree,
  tab: CurrentTab,
  g: KamGroup,
  orders: OrderGroup[],
  team: OrderGroup['latest']['team'],
  profiles: Awaited<ReturnType<typeof loadProfiles>>,
  actorId: string | null,
  now: Date,
): Promise<Made> => {
  const rows = orders.flatMap((o) => o.rows).sort((a, b) => a.sheetRow - b.sheetRow);
  const latest = latestRow(rows);
  const whole = withBlanksFilled(g.latest.row, g.rows);
  const r = { ...withBlanksFilled(latest.row, rows), team };
  for (const k of SHARED) if (r[k] === null) (r as Record<string, unknown>)[k] = whole[k];
  // Order Number is unique; a number another project already holds is left empty, as in the sync.
  const orderNumber = r.orderNumber && !(await tx.project.findFirst({ where: { orderNumber: r.orderNumber }, select: { id: true } })) ? r.orderNumber : null;
  const name = projectName(r.clientUserId, shownProfile(profiles)(r.profileId, r.profileName), r.totalValueCents);
  const status = latestStatus(rows) ?? 'WIP';
  const created = await tx.project.create({
    data: kamProjectData({ row: r, status, sheetRow: latest.sheetRow, sourceId: tab.source.id, name, orderNumber, now }),
    select: { id: true, name: true },
  });
  // T-270 / ADR 0060 §2: the project's orders, current from the start, so every line below carries it.
  const currentOrderId = await createImportOrders(tx, created.id, team?.teamId ?? null, rows, tab.source.id, actorId, now);
  // The Portal Bot line: no actor, and it does not move workActivityAt.
  await tx.workEvent.create({ data: { projectId: created.id, type: 'INSTRUCTION_SHEET', orderId: currentOrderId, actorId: null, meta: { url: r.instructionUrl, ...(currentOrderId ? { orderId: currentOrderId } : {}), ...(r.instructionUrl ? {} : { missing: true }) }, createdAt: now } });
  // With no team, the Managers of its service line hear of it (ADR 0106).
  const notice: WorkNoticeInput = team
    ? newProjectNotice(team.teamId, name)
    : { type: NOTIFICATION_TYPE.ORDER_ADDED, to: ['OPERATION'], fromSide: null, actorId: null, popup: true, extra: { orderNumber: r.orderNumber ?? orders[0].key, needsTeam: true } };
  const { publish } = await projectNotice(tx, tree, created.id, notice, now);
  return { project: created, publish, teamId: team?.teamId ?? null, url: r.instructionUrl };
};

export type Placed = {
  /** The threads the orders are in now, in the order they were placed. */
  projects: { id: string; name: string }[];
  /** `joined`: the team already had a thread with this client. `projectId`: the thread it is in now. */
  orders: { id: string; orderNumber: string; joined: boolean; projectId: string; teamId: string | null }[];
  /** ADR 0143: orders not made: tip rows, tips with no main order, numbers another project has. */
  held: Held[];
  /** After the commit. */
  publish: () => Promise<void>;
};

/**
 * ADR 0150: the project an order with no Delivered By team joins: of the projects with this client + profile key (never
 * limited by month), one with a team, the one with the newest order. None when no project has a team: the order then gets
 * its own project in Needs a team.
 */
export const homeThread = async (tx: Prisma.TransactionClient, projectKey: string): Promise<{ id: string; teamId: string } | null> => {
  if (!projectKey) return null;
  const all = await tx.project.findMany({
    where: { projectKey, teamId: { not: null } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, teamId: true, orders: { orderBy: { createdAt: 'desc' }, take: 1, select: { createdAt: true } } },
  });
  const newest = (p: (typeof all)[number]) => p.orders[0]?.createdAt.getTime() ?? 0;
  const pick = [...all].sort((a, b) => newest(b) - newest(a))[0];
  return pick?.teamId ? { id: pick.id, teamId: pick.teamId } : null;
};

export const placeOrders = async (
  tx: Prisma.TransactionClient,
  tree: OrgTree,
  tab: CurrentTab,
  g: KamGroup,
  orders: OrderGroup[],
  profiles: Awaited<ReturnType<typeof loadProfiles>>,
  actorId: string | null,
  now: Date,
): Promise<Placed> => {
  // ADR 0143: never a second order for a number the portal has, and never an order for a tip of a main order.
  const { keep, held } = await holdBack(tx, { sourceId: tab.source.id, tabRows: tab.rows }, orders);
  // ADR 0150: an order with no Delivered By team goes into the project with a team this client + profile already has, in
  // any month, and takes that team. With none, it gets its own project in Needs a team.
  const home = keep.some((o) => !o.latest.team) ? await homeThread(tx, g.key) : null;
  const threads = new Map<string, OrderGroup[]>();
  for (const o of keep) {
    const id = o.latest.team ? o.latest.team.teamId : home ? `home:${home.id}` : `order:${o.key}`;
    threads.set(id, [...(threads.get(id) ?? []), o]);
  }
  const placed: Placed['projects'] = [];
  const list: Placed['orders'] = [];
  const after: (() => Promise<void>)[] = [];
  for (const group of threads.values()) {
    const team = group[0].latest.team;
    const there = team ? await teamThread(tx, g.key, team.teamId) : home;
    if (there) {
      const project = await tx.project.findUniqueOrThrow({ where: { id: there.id }, select: syncProjectSelect });
      const res = await syncProjectOrders(tx, tree, { project, rows: g.rows, sourceId: tab.source.id, actorId, trigger: 'ADD_ORDER', addKeys: new Set(group.map((o) => o.key)), brief: actorId === null, now });
      placed.push({ id: project.id, name: project.name });
      list.push(...res.added.map((a) => ({ id: a.id, orderNumber: a.orderNumber, joined: true, projectId: project.id, teamId: team?.teamId ?? project.teamId ?? null })));
      after.push(res.publish);
      continue;
    }
    const made = await createThread(tx, tree, tab, g, group, team, profiles, actorId, now);
    placed.push(made.project);
    const rows = await tx.order.findMany({ where: { projectId: made.project.id }, orderBy: { orderKey: 'asc' }, select: { id: true, orderKey: true, orderNumber: true } });
    list.push(...rows.map((o) => ({ id: o.id, orderNumber: o.orderNumber ?? o.orderKey, joined: false, projectId: made.project.id, teamId: made.teamId })));
    after.push(() => afterCreate(made, actorId));
  }
  return {
    projects: placed,
    orders: list,
    held,
    publish: async () => {
      for (const send of after) await send();
    },
  };
};

/** After the transaction: notices, the project group, issue links and the Portal Bot line in chat. */
const afterCreate = async (made: Made, senderId: string | null): Promise<void> => {
  const projectId = made.project.id;
  if (made.publish) await made.publish();
  if (made.teamId) {
    const members = await prisma.membership.findMany({ where: { unitId: made.teamId }, select: { userId: true } });
    await queueFanout({ userIds: members.map((m) => m.userId), event: { type: 'projects_changed', teamId: made.teamId } });
  }
  await syncProjectGroupSafely(projectId);
  try {
    await linkIssues();
  } catch (err) {
    console.error('Linking issues after a KAM import failed', (err as Error).message);
  }
  // ADR 0052: the same line goes to the project group when chat is on (postSystemMessage checks the switch).
  if (!senderId) return;
  try {
    const group = await prisma.conversation.findUnique({ where: { projectId }, select: { id: true } });
    if (group) await postSystemMessage({ conversationId: group.id, senderId, clientId: `kam-instruction-${projectId}`, body: made.url ? botLine(made.url) : NO_SHEET_LINE });
  } catch (err) {
    console.error('Posting the instruction sheet line failed', projectId, (err as Error).message);
  }
};

/**
 * ADR 0127: the Sales team a profile made by this person's add goes to. The Super Admin and anyone not in Sales: none
 * (Unassigned). A Sales member or Lead: the Sales team they belong to directly (the oldest membership when more than
 * one); a Manager above several teams with no team of their own: none, unless only one team is below them.
 */
export const salesTeamForNewProfile = async (db: Pick<Prisma.TransactionClient, 'membership'>, actor: Actor, tree: OrgTree): Promise<string | null> => {
  if (isSuperAdmin(actor)) return null;
  const teams = [...workScope(actor, tree).salesTeams];
  if (teams.length === 0) return null;
  const own = await db.membership.findFirst({ where: { userId: actor.id, unitId: { in: teams } }, orderBy: [{ createdAt: 'asc' }, { unitId: 'asc' }], select: { unitId: true } });
  return own?.unitId ?? (teams.length === 1 ? teams[0] : null);
};

/** ADR 0127: a plain Sales member holds the profile their add just made (when on shift), so they can open the order. */
export const holdIfPlainMember = async (tx: Prisma.TransactionClient, actor: Actor, tree: OrgTree, profileId: string, now: Date): Promise<boolean> => {
  const scope = workScope(actor, tree);
  const p = await tx.profile.findUniqueOrThrow({ where: { id: profileId }, select: { id: true, name: true, salesTeamId: true } });
  if (!p.salesTeamId || !scope.salesMemberTeams.has(p.salesTeamId)) return false;
  return holdNewProfile(tx, actor.id, p, now);
};

/** The group again, after its profile was made, so every row carries the new profile id. */
const regroup = (tab: CurrentTab, lookups: Lookups, profiles: ProfileLookups, key: string): KamGroup =>
  groupsOf(tab, { ...lookups, profiles: profiles.byKey }, (r) => r.projectKey === key)[0];

/**
 * POST /work/kam-import: reads the tab again, finds the group by its key and creates the project as the sync did.
 * Runs under the KAM lock, so two people (or the status job) never make the same project twice.
 * ADR 0103: kept as the manual way in, for when the automatic import below is off or the sheet could not be read.
 */
export const importProject = async (actor: Actor, tree: OrgTree, body: KamImportBody): Promise<ImportResult> => {
  requireImporter(actor, tree);
  const tab = await readCurrentTab();
  const lookups = await loadLookups();
  const key = projectKeyOf(body.clientUserId, body.profileName);
  const now = new Date();

  const out = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`select pg_advisory_xact_lock(${SYNC_LOCK_KEY})`;
      const existing = await tx.project.findFirst({ where: { projectKey: key }, orderBy: { createdAt: 'asc' }, select: { id: true, name: true, profileId: true } });
      if (existing) {
        await requireOwnProfile(tx, actor, tree, existing.profileId);
        return { created: false as const, project: { id: existing.id, name: existing.name } };
      }

      const profiles = await loadProfiles(tx);
      let [g] = groupsOf(tab, { ...lookups, profiles: profiles.byKey }, (r) => r.projectKey === key);
      if (!g) throw new AppError(404, NOT_IN_SHEET);
      // A profile the portal does not know is made below (ADR 0127).
      if (g.latest.row.profileId) await requireOwnProfile(tx, actor, tree, g.latest.row.profileId);
      if (orderGroupsOf(g.rows).every((o) => missingOfRow(o.latest).length > 0) || missingOf(g).length > 0)
        throw new AppError(422, `Fill these in the KAM sheet first, then try again: ${missingOf(g).join(', ')}.`);
      if (!withBlanksFilled(g.latest.row, g.rows).profileId) {
        const got = await ensureKnownProfile(tx, g.latest.row.profileName, profiles, {
          salesTeamId: await salesTeamForNewProfile(tx, actor, tree),
          actorId: actor.id,
          source: 'manual',
        });
        if (got.status === 'hidden') throw new AppError(422, PROFILE_HIDDEN);
        // A profile someone else made at the same moment is checked as any other. The one just made for this person
        // is theirs to add, though a plain member does not hold it yet (ADR 0127).
        if (got.status === 'existing') await requireOwnProfile(tx, actor, tree, got.profileId);
        else await holdIfPlainMember(tx, actor, tree, got.profileId, now);
        g = regroup(tab, lookups, profiles, key);
      }
      const ready = orderGroupsOf(g.rows).filter((o) => missingOfRow(o.latest).length === 0);
      const worth = ready.filter(worthAThread);
      return { created: true as const, g, placed: await placeOrders(tx, tree, tab, g, worth.length ? worth : ready, profiles, actor.id, now) };
    },
    { timeout: 60_000, maxWait: 60_000 },
  );
  if (!out.created) return { created: false, project: out.project };
  if (out.placed.projects.length === 0) throw new AppError(409, out.placed.held[0]?.reason ?? NOT_IN_SHEET);
  await out.placed.publish();
  // ADR 0118: a person's import is a row in the sync log too, started by that person.
  const log = emptyImportLog();
  addPlaced(log, out.g, out.placed);
  await logImportRun({ startedAt: now, trigger: 'MANUAL', userId: actor.id, log, message: 'Import from KAM' });
  return { created: true, project: out.placed.projects[0], threads: out.placed.projects.length };
};

// ───────────────────────── ADR 0120: new orders in the KAM sync ─────────────────────────

export type AutoImportResult =
  | { status: 'no-source' | 'failed'; message: string }
  | { status: 'done'; created: number; joined: number; skipped: { key: string; reason: string }[]; log: ImportLog };

/** Lists a skipped order (or the whole client + profile when `o` is null) for the worker console and the sync log. */
type Skip = (g: KamGroup, o: OrderGroup | null, reason: string) => void;

export const NO_ORDERS_YET = 'This client has a thread with no orders yet; add its orders by hand first';
export const RENUMBERED = 'The Order Number in this row changed; the sync renames the order';

/**
 * The new-order part of every KAM sync (ADR 0120: the 10-minute run, Update order statuses and the webhook).
 * Every order of the current tab the portal does not have, whatever its status:
 *  - an empty Order Number, Amount or Instruction Sheet is skipped with the reason and tried again next run;
 *  - an empty or unknown Delivered By is placed with no team (Needs a team, ADR 0149); a later sync gives the team;
 *  - a profile the portal does not know is made first, Unassigned (ADR 0127);
 *  - otherwise it goes into the thread of the same client + profile + team, or a new thread for that team with the
 *    order's own status (placeOrders, the same as Import from KAM).
 * An order the portal has, in any thread of the client, is never added again. Also skipped with the reason: a profile
 * name of a hidden profile, and orders of a thread the Super Admin deleted (ADR 0109). Each client + profile is one transaction under the KAM lock, so a person's import at the same moment
 * never makes it twice.
 */
export const autoImportNew = async (now: Date = new Date(), read?: CurrentTab): Promise<AutoImportResult> => {
  let tab: CurrentTab;
  try {
    tab = read ?? (await readCurrentTab());
  } catch (err) {
    const message = (err as Error).message;
    return { status: message === NO_TAB ? 'no-source' : 'failed', message };
  }
  const tree = await getOrgTree();
  const lookups = await loadLookups();
  const first = await loadProfiles(prisma as unknown as Prisma.TransactionClient);
  const groups = groupsOf(tab, { ...lookups, profiles: first.byKey }, () => true);
  const threads = await prisma.project.findMany({
    where: { projectKey: { in: groups.map((g) => g.key) } },
    select: { projectKey: true, orders: { select: { orderKey: true, sourceId: true, sheetRow: true } } },
  });
  // ADR 0143: every order key of the tab, to know a row whose Order Number changed (the status sync renames that order).
  const sheetKeys = new Set(groups.flatMap((g) => g.rows.map((r) => orderKeyOf(r.row))));
  const renamedAt = new Map<string, Set<number>>();
  const inPortal = new Map<string, Set<string>>();
  const emptyThread = new Set<string>();
  for (const t of threads) {
    const keys = inPortal.get(t.projectKey) ?? new Set<string>();
    for (const o of t.orders) {
      keys.add(normaliseOrderKey(o.orderKey));
      if (o.sourceId === tab.source.id && o.sheetRow != null && !o.orderKey.includes('|') && !sheetKeys.has(normaliseOrderKey(o.orderKey))) {
        renamedAt.set(t.projectKey, (renamedAt.get(t.projectKey) ?? new Set<number>()).add(o.sheetRow));
      }
    }
    inPortal.set(t.projectKey, keys);
    if (t.orders.length === 0) emptyThread.add(t.projectKey);
  }
  const deleted = await deletedOrders(now);

  const skipped: { key: string; reason: string }[] = [];
  const log: ImportLog = { ...emptyImportLog(), source: 'sync' };
  const skip: Skip = (g, o, reason) => {
    skipped.push({ key: o ? `${g.key} ${o.key}` : g.key, reason });
    const row = o ? o.latest : g.latest.row;
    addSkipped(log, { client: row.clientUserId, profile: row.profileName || null, orderNumber: o ? (o.latest.orderNumber ?? o.key) : null, teamId: o?.latest.team?.teamId ?? null, reason });
  };

  let created = 0;
  let joined = 0;
  for (const g of groups) {
    const have = inPortal.get(g.key) ?? new Set<string>();
    // ADR 0109: an order of a thread the Super Admin deleted comes back only by hand.
    const fresh = orderGroupsOf(g.rows).filter((o) => !have.has(o.key) && !deleted.has(`${g.key} ${o.key}`));
    if (fresh.length === 0) continue;
    // ADR 0143: the row held another Order Number that is gone from the sheet: the status sync renames that order.
    const moved = renamedAt.get(g.key);
    const unmoved = fresh.filter((o) => {
      if (!moved || !o.rows.some((r) => moved.has(r.sheetRow))) return true;
      skip(g, o, RENUMBERED);
      return false;
    });
    // ADR 0143: tips are counted by the sync; a tip with no main order and a number another project has raise an issue.
    const { keep: news, held } = await holdBack(prisma, { sourceId: tab.source.id, tabRows: tab.rows }, unmoved);
    for (const h of held) if (h.kind !== 'tip') skip(g, h.group, h.reason);
    if (news.length === 0) continue;
    // A thread made before orders existed: its orders are not known, so nothing is matched or added for it.
    if (emptyThread.has(g.key)) {
      for (const o of news) skip(g, o, NO_ORDERS_YET);
      continue;
    }
    const ready: OrderGroup[] = [];
    for (const o of news) {
      // ADR 0149: an order the portal does not have needs its Order Number and Amount (ADR 0158: no Instruction Sheet needed; the client is
      // checked when the row is read); without one it is skipped and tried again next run. Delivered By is not needed:
      // with no team the order waits in Needs a team, and a later sync gives the team.
      const missing = [...(normaliseOrderNumber(o.latest.orderNumber ?? '') ? [] : ['Order Number']), ...missingOfRow(o.latest)];
      if (missing.length > 0) skip(g, o, `Missing: ${missing.join(', ')}`);
      else ready.push(o);
    }
    if (ready.length === 0) continue;
    try {
      const out = await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`select pg_advisory_xact_lock(${SYNC_LOCK_KEY})`;
          // Read again under the lock: a person may have added the order a moment ago.
          const known = await keysInPortal(tx, g.key);
          let still = ready.filter((o) => !known.has(o.key));
          if (still.length === 0) return null;
          const profiles = await loadProfiles(tx);
          let group = g;
          // ADR 0127: a profile the portal does not know is made first, with no team (Unassigned).
          if (!withBlanksFilled(g.latest.row, g.rows).profileId) {
            const got = await ensureKnownProfile(tx, g.latest.row.profileName, profiles, { salesTeamId: null, actorId: null, source: 'sync' });
            if (got.status === 'hidden') return 'hidden' as const;
            group = regroup(tab, lookups, profiles, g.key);
            const keys = new Set(still.map((o) => o.key));
            still = orderGroupsOf(group.rows).filter((o) => keys.has(o.key));
          }
          return { group, placed: await placeOrders(tx, tree, tab, group, still, profiles, null, now) };
        },
        { timeout: 60_000, maxWait: 60_000 },
      );
      if (!out) continue;
      if (out === 'hidden') {
        for (const o of ready) skip(g, o, PROFILE_HIDDEN);
        continue;
      }
      const { placed } = out;
      for (const h of placed.held) if (h.kind !== 'tip') skip(g, h.group, h.reason);
      const before = { created: log.created, joined: log.joined };
      addPlaced(log, out.group, placed);
      created += log.created - before.created;
      joined += log.joined - before.joined;
      await placed.publish();
    } catch (err) {
      for (const o of ready) skip(g, o, (err as Error).message.slice(0, 200));
    }
  }
  return { status: 'done', created, joined, skipped, log };
};
