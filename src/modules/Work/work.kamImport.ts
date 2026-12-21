import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import type { ColumnMap, HeaderResult } from '../../lib/google/headers';
import { findHeaders } from '../../lib/google/headers';
import { readSheetTab } from '../../lib/google/readTab';
import { prisma } from '../../lib/prisma';
import { getOrgTree } from '../../authz/orgTree';
import { isSuperAdmin, isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { syncProjectGroupSafely } from '../Conversation/projectGroup';
import { linkIssues } from '../Issue/issue.link';
import { postSystemMessage } from '../Message/systemMessage';
import { queueFanout } from '../Notification/notification.fanout';
import { kamProjectData, loadLookups, loadProfiles, newProjectNotice, shownProfile } from '../Sync/kam.create';
import { latestStatus, type KeyRow, withBlanksFilled } from '../Sync/kam.plan';
import { mirrorTabOf, refreshMirrorSafely } from '../Sync/kam.mirror';
import { parseRow, type Lookups } from '../Sync/kam.row';
import { SYNC_LOCK_KEY } from '../Sync/kam.sync';
import { projectKeyOf, projectName } from '../Sync/project.name';
import { workScope } from './work.access';
import { isPlainSales, namedProfilesWhere, NOT_HELD_PLAIN, PROFILE_NOT_HELD } from './work.holding';
import { projectNotice } from './work.notify';
import { createImportOrders, missingOf as missingOfRow, orderGroupsOf } from './work.orderSync';

// ADR 0058 §1: Sales imports a project from the current KAM tab by Client User ID + Profile. Nothing is created
// from the sheet any other way.

export const KAM_DOWN = 'KAM sheet not reachable, try again later.';
export const NO_TAB = 'No KAM sheet is set for this month yet.';
const SALES_ONLY = 'Only Sales can import from KAM';
const PROFILE_UNKNOWN = 'This profile is not set up in the portal yet. Ask an admin to add it.';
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
    throw new AppError(503, KAM_DOWN);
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
  const groups = all.filter((g) => (g.latest.row.profileId ? allowed.has(g.latest.row.profileId) : !plain));
  const refused = all.map((g) => g.latest.row.profileId).filter((x): x is string => !!x && !allowed.has(x));
  const ownTeam = new Set(
    refused.length ? (await prisma.profile.findMany({ where: { id: { in: refused }, salesTeamId: { in: [...scope.salesMemberTeams] } }, select: { id: true } })).map((p) => p.id) : [],
  );
  const notHeld = all.filter((g) => (g.latest.row.profileId ? ownTeam.has(g.latest.row.profileId) : plain)).length;
  const hidden = { notHeld, notHeldText: notHeld > 0 ? NOT_HELD_PLAIN : null };
  if (groups.length === 0) return { rows: [], ...hidden };
  const shown = shownProfile(profiles);
  const teamIds = [...new Set(groups.map((g) => g.latest.row.team?.teamId).filter((x): x is string => !!x))];
  const [existing, teams] = await Promise.all([
    prisma.project.findMany({
      where: { projectKey: { in: groups.map((g) => g.key) } },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, projectKey: true, orders: { select: { orderKey: true } } },
    }),
    prisma.orgUnit.findMany({ where: { id: { in: teamIds } }, select: { id: true, name: true } }),
  ]);
  const teamName = new Map(teams.map((t) => [t.id, t.name]));
  return {
    ...hidden,
    rows: groups.map((g) => {
      const r = g.latest.row;
      const found = existing.find((p) => p.projectKey === g.key);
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
        // T-270: Order Numbers of this group the project does not have yet ("New order" mark, "Add order to project").
        newOrders:
          found && found.orders.length > 0
            ? orderGroupsOf(g.rows)
                .filter((o) => !found.orders.some((x) => x.orderKey === o.key))
                .map((o) => ({ orderNumber: o.merged.latest.orderNumber ?? o.key, missing: missingOfRow(o.latest) }))
            : [],
        name: projectName(r.clientUserId, shown(r.profileId, r.profileName), r.totalValueCents),
      };
    }),
  };
};

export type ImportResult = { created: boolean; project: { id: string; name: string } };

/** The Portal Bot line (ADR 0058 §1.9). */
export const botLine = (url: string) => `Portal Bot · Instruction Sheet: ${url}`;

type Made = { project: { id: string; name: string }; publish: (() => Promise<void>) | null; teamId: string | null; url: string };

/** Creates the project and its orders from one sheet group, inside the caller's transaction (under the KAM lock). */
const createFromGroup = async (
  tx: Prisma.TransactionClient,
  tree: OrgTree,
  tab: CurrentTab,
  g: KamGroup,
  profiles: Awaited<ReturnType<typeof loadProfiles>>,
  actorId: string | null,
  now: Date,
): Promise<Made> => {
  const r = withBlanksFilled(g.latest.row, g.rows);
  // Order Number is unique; a number another project already holds is left empty, as in the sync.
  const orderNumber = r.orderNumber && !(await tx.project.findFirst({ where: { orderNumber: r.orderNumber }, select: { id: true } })) ? r.orderNumber : null;
  const name = projectName(r.clientUserId, shownProfile(profiles)(r.profileId, r.profileName), r.totalValueCents);
  const status = latestStatus(g.rows) ?? 'WIP';
  const created = await tx.project.create({
    data: kamProjectData({ row: r, status, sheetRow: g.latest.sheetRow, sourceId: tab.source.id, name, orderNumber, now }),
    select: { id: true, name: true },
  });
  // T-270 / ADR 0060 §2: the project's orders, current from the start, so every line below carries it.
  await createImportOrders(tx, created.id, g.rows, tab.source.id, actorId, now);
  // The Portal Bot line: no actor, and it does not move workActivityAt.
  await tx.workEvent.create({ data: { projectId: created.id, type: 'INSTRUCTION_SHEET', actorId: null, meta: { url: r.instructionUrl }, createdAt: now } });
  const publish = r.team ? (await projectNotice(tx, tree, created.id, newProjectNotice(r.team.teamId, name), now)).publish : null;
  return { project: created, publish, teamId: r.team?.teamId ?? null, url: r.instructionUrl as string };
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
    if (group) await postSystemMessage({ conversationId: group.id, senderId, clientId: `kam-instruction-${projectId}`, body: botLine(made.url) });
  } catch (err) {
    console.error('Posting the instruction sheet line failed', projectId, (err as Error).message);
  }
};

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
      const [g] = groupsOf(tab, { ...lookups, profiles: profiles.byKey }, (r) => r.projectKey === key);
      if (!g) throw new AppError(404, NOT_IN_SHEET);
      // A profile the portal does not know is refused below with its own message.
      if (g.latest.row.profileId) await requireOwnProfile(tx, actor, tree, g.latest.row.profileId);
      const missing = missingOf(g);
      if (missing.length > 0) throw new AppError(422, `Fill these in the KAM sheet first, then try again: ${missing.join(', ')}.`);
      if (!withBlanksFilled(g.latest.row, g.rows).profileId) throw new AppError(422, PROFILE_UNKNOWN);
      return { created: true as const, made: await createFromGroup(tx, tree, tab, g, profiles, actor.id, now) };
    },
    { timeout: 60_000, maxWait: 60_000 },
  );
  if (!out.created) return { created: false, project: out.project };
  await afterCreate(out.made, actor.id);
  return { created: true, project: out.made.project };
};

// ───────────────────────── ADR 0103: automatic import of new projects ─────────────────────────

export type AutoImportResult =
  | { status: 'no-source' | 'failed'; message: string }
  | { status: 'done'; created: number; closed: number; skipped: { key: string; reason: string }[] };

const CLOSED_STATUS: readonly string[] = ['DELIVERED', 'CANCELLED'];

/** Only running work comes in by itself: a group whose every known status is Delivered or Cancelled is left out. */
export const isRunningGroup = (rows: readonly KeyRow[]): boolean => {
  const known = rows.flatMap((r) => (r.row.status ? [r.row.status as string] : []));
  return known.length === 0 || known.some((s) => !CLOSED_STATUS.includes(s));
};

/**
 * Creates a project for every group of the current tab the portal does not have yet, the same way Import from KAM
 * does. A group with an empty required field or a profile the portal does not know is skipped and listed, so Sales
 * or a Manager can fix the sheet or import it by hand. Delivered and cancelled projects are left out (counted in
 * `closed`); Import from KAM still takes them. Each project is made in its own transaction under the KAM
 * lock, so a manual import running at the same time never makes it twice. Changes nothing that already exists.
 */
export const autoImportNew = async (now: Date = new Date()): Promise<AutoImportResult> => {
  let tab: CurrentTab;
  try {
    tab = await readCurrentTab();
  } catch (err) {
    const message = (err as Error).message;
    return { status: message === NO_TAB ? 'no-source' : 'failed', message };
  }
  const tree = await getOrgTree();
  const lookups = await loadLookups();
  const first = await loadProfiles(prisma as unknown as Prisma.TransactionClient);
  const groups = groupsOf(tab, { ...lookups, profiles: first.byKey }, () => true);
  const known = new Set((await prisma.project.findMany({ where: { projectKey: { in: groups.map((g) => g.key) } }, select: { projectKey: true } })).map((p) => p.projectKey));
  const skipped: { key: string; reason: string }[] = [];
  let created = 0;
  let closed = 0;
  for (const g of groups) {
    if (known.has(g.key)) continue;
    if (!isRunningGroup(g.rows)) {
      closed += 1;
      continue;
    }
    const missing = missingOf(g);
    if (missing.length > 0) {
      skipped.push({ key: g.key, reason: `Missing: ${missing.join(', ')}` });
      continue;
    }
    if (!withBlanksFilled(g.latest.row, g.rows).profileId) {
      skipped.push({ key: g.key, reason: PROFILE_UNKNOWN });
      continue;
    }
    try {
      const made = await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`select pg_advisory_xact_lock(${SYNC_LOCK_KEY})`;
          if (await tx.project.findFirst({ where: { projectKey: g.key }, select: { id: true } })) return null;
          return createFromGroup(tx, tree, tab, g, await loadProfiles(tx), null, now);
        },
        { timeout: 60_000, maxWait: 60_000 },
      );
      if (!made) continue;
      created += 1;
      await afterCreate(made, null);
    } catch (err) {
      skipped.push({ key: g.key, reason: (err as Error).message.slice(0, 200) });
    }
  }
  return { status: 'done', created, closed, skipped };
};
