import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { createSharedRateLimiter, newSharedRateLimitStore } from '../../lib/sharedRateLimit';
import { applyUpdate, loadLookups, loadProfiles, shownProfile } from '../Sync/kam.create';
import { planSync, type ExistingProject } from '../Sync/kam.plan';
import { refreshMirrorSafely } from '../Sync/kam.mirror';
import { runFill } from '../Sync/kam.writeBack';
import { readSheetTab, sheetCells } from '../../lib/google/readTab';
import { SYNC_LOCK_KEY } from '../Sync/kam.sync';
import { canKamFill, workScope } from './work.access';
import { groupsOf, keysInPortal, readCurrentTab } from './work.kamImport';
import { loadProject, sidesOf } from './work.service';
import { isClosedStatus, normaliseOrderKey } from './work.orders';
import { holdBack } from './work.tips';
import { moveToTeam } from './work.thread';
import { orderGroupsOf, syncProjectOrders, waitingLine, syncProjectSelect, type OrderSyncResult } from './work.orderSync';

// ADR 0058 §3 and ADR 0106: "Sync from KAM" inside a thread, always pressed by a person.
//   - the thread's own orders follow the sheet, and empty fields are filled;
//   - a new order whose Delivered By is this thread's team joins it;
//   - a running order with an empty Delivered By stays out and is named in the answer (`noTeam`);
//   - an order of another team is neither added nor named;
//   - a thread without a team goes to the team the sheet names for its order.

export const FILL_NOTHING = 'Nothing new in the KAM sheet yet.';
export const FILL_ROW_GONE = "This project's row is not in this month's KAM sheet.";

const LABEL: Record<string, string> = {
  orderNumber: 'Order Number',
  salesPersonId: 'Sales person',
  salesEmployeeId: 'E. ID',
  salesTeamText: 'Sales Department',
  orderDate: 'Incoming Date',
  profileId: 'Profile',
  orderLink: 'Order Link',
  instructionUrl: 'Instruction Sheet',
  category: 'Category',
  deliveredBy: 'Delivered By',
  valueCents: 'Delivered Amount',
  deadlineAt: 'Deli_Last_Time',
  totalValueCents: 'Total Project Value',
};

export type FillResult = {
  filled: string[];
  message: string;
  /** T-270 / T-271: orders added, waiting on missing fields, and order fields changed by this press. */
  orders?: { added: { id: string; orderNumber: string }[]; blocked: OrderSyncResult['blocked']; changed: number };
  /** ADR 0106: the client's running orders with an empty Delivered By in the sheet. */
  noTeam?: string[];
  /** Where the thread is now, when its order went to a thread the team already had. */
  projectId?: string;
};

type Sheet = { tab: Awaited<ReturnType<typeof readCurrentTab>>; lookups: Awaited<ReturnType<typeof loadLookups>> };

/** One sheet read (it also refreshes the KAM mirror, ADR 0060 §3.2) and the lookups, shared by a run of fills. */
const readSheet = async (): Promise<Sheet> => {
  const tab = await readCurrentTab();
  await refreshMirrorSafely(tab.source.id, tab.rows, tab.headers.columns);
  return { tab, lookups: await loadLookups() };
};

export const kamFill = async (actor: Actor, tree: OrgTree, projectId: string, sheet?: Sheet): Promise<FillResult> => {
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, projectId, { noTeam: true });
  if (!canKamFill(actor, scope, sidesOf(p))) throw new AppError(403, 'You are not allowed to sync this project from KAM');
  // 2026-12-14: one "Sync from KAM" per project every 5 minutes, whoever presses it (Super Admin and the
  // "sync all" run, which passes its own sheet, are exempt). A failed sync gives its turn back.
  const limited = !sheet && actor.systemRole !== 'SUPER_ADMIN';
  if (limited) {
    const hit = await kamFillLimiter.consume(projectId);
    if (!hit.allowed) throw new AppError(429, kamFillWait(hit.retryAfterSeconds));
  }
  try {
    const res = await fillOne(actor, tree, projectId, sheet);
    // ADR 0151: this project's empty Delivered By cells are filled too (never fails the press). The "sync all" run
    // (its own sheet) leaves it to the KAM sync.
    if (!sheet) await runFill('project Sync from KAM', () => ({ readTab: readSheetTab, cells: sheetCells }), null, [res.projectId ?? projectId]);
    // The person is told to fill the sheet and press again, so that press is not made to wait.
    if (limited && (res.noTeam?.length || res.orders?.blocked.length)) await kamFillLimiter.refund(projectId).catch(() => undefined);
    return res;
  } catch (e) {
    if (limited) await kamFillLimiter.refund(projectId).catch(() => undefined);
    throw e;
  }
};

export const KAM_FILL_LIMIT = { max: 1, windowMs: 5 * 60 * 1000 };
export const kamFillStore = newSharedRateLimitStore();
export const kamFillLimiter = createSharedRateLimiter(kamFillStore, 'kam-fill', KAM_FILL_LIMIT);
export const kamFillWait = (seconds: number) =>
  `This project was synced from KAM in the last 5 minutes. Try again in ${Math.max(1, Math.ceil(seconds / 60))} min.`;

const fillOne = async (actor: Actor, tree: OrgTree, projectId: string, sheet?: Sheet): Promise<FillResult> => {

  const { tab, lookups } = sheet ?? (await readSheet());
  const now = new Date();

  const out = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`select pg_advisory_xact_lock(${SYNC_LOCK_KEY})`;
      const project = await tx.project.findUniqueOrThrow({ where: { id: projectId } });
      const profiles = await loadProfiles(tx);
      const lookupsNow = { ...lookups, profiles: profiles.byKey };
      const [group] = groupsOf(tab, lookupsNow, (r) => r.projectKey === project.projectKey);
      if (!group) return { gone: true as const };
      const current = await tx.project.findUniqueOrThrow({ where: { id: projectId }, select: syncProjectSelect });
      const own = await tx.order.findMany({ where: { projectId }, select: { id: true, orderKey: true } });
      const inPortal = await keysInPortal(tx, project.projectKey);
      const groups = orderGroupsOf(group.rows);
      // ADR 0143: tips and numbers another project has never become an order here.
      const news = own.length ? (await holdBack(tx, { sourceId: tab.source.id, tabRows: tab.rows }, groups.filter((g) => !inPortal.has(g.key)))).keep : [];
      const addKeys = new Set(news.filter((g) => project.teamId && g.latest.team?.teamId === project.teamId).map((g) => g.key));
      const noTeam = news.filter((g) => !g.merged.deliveredBy && !isClosedStatus(g.merged.status ?? 'WIP')).map((g) => g.merged.latest.orderNumber ?? g.key);
      const orders = await syncProjectOrders(tx, tree, { project: current, rows: group.rows, sourceId: tab.source.id, actorId: actor.id, trigger: 'KAM_FILL', addKeys, tabRows: tab.rows, now });

      // The thread's own rows only: another thread of the client never fills this one.
      const mine = own.length ? groups.filter((g) => own.some((o) => normaliseOrderKey(o.orderKey) === g.key) || addKeys.has(g.key)) : groups;
      const sheetRows = new Set(mine.flatMap((g) => g.rows.map((r) => r.sheetRow)));
      const ownRows = tab.rows.map((raw, i) => (i === 0 || sheetRows.has(i + 1) ? raw : []));
      // ADR 0083: this project's status and amount follow the sheet.
      const plan = planSync(ownRows, tab.headers, lookupsNow, new Map<string, ExistingProject>([[project.projectKey, project]]), { statusFollows: true, amountFollows: true });
      const u = plan.updates.find((x) => x.existing.id === projectId);
      const res = u ? await applyUpdate(tx, { ...u, team: null }, now, shownProfile(profiles)) : null;
      const filled = [...(res?.filled ?? [])];
      const labels = filled.map((k) => LABEL[k] ?? k);

      // A thread without a team: the sheet's Delivered By gives it one, order by order, the running ones first.
      const publish: (() => Promise<void>)[] = [];
      let at = projectId;
      if (!project.teamId) {
        const named = own.length
          ? mine.flatMap((g) => (g.latest.team ? own.filter((o) => normaliseOrderKey(o.orderKey) === g.key).map((o) => ({ orderId: o.id as string | null, team: g.latest.team!, closed: isClosedStatus(g.merged.status ?? 'WIP') })) : []))
          : mine.flatMap((g) => (g.latest.team ? [{ orderId: null, team: g.latest.team, closed: false }] : [])).slice(0, 1);
        const names = new Map((await tx.orgUnit.findMany({ where: { id: { in: named.map((n) => n.team.teamId) } }, select: { id: true, name: true } })).map((t) => [t.id, t.name]));
        for (const n of named.sort((a, b) => Number(a.closed) - Number(b.closed))) {
          // An earlier order may have taken the whole thread along.
          const from = n.orderId ? (await tx.order.findUniqueOrThrow({ where: { id: n.orderId }, select: { projectId: true } })).projectId : projectId;
          const name = names.get(n.team.teamId) ?? '';
          const moved = await moveToTeam(tx, tree, { projectId: from, orderId: n.orderId, team: { id: n.team.teamId, name, serviceLineId: n.team.serviceLineId }, actorId: actor.id, side: null, how: 'SHEET', now });
          publish.push(moved.publish);
          if (from === at) at = (await tx.project.findUnique({ where: { id: at }, select: { id: true } })) ? at : moved.projectId;
          if (!filled.includes('teamId')) filled.push('teamId');
          const label = `Operation team (${name})`;
          if (!labels.includes(label)) labels.push(label);
        }
      }
      return { gone: false as const, filled, labels, publish, orders, noTeam, projectId: at };
    },
    { timeout: 60_000, maxWait: 60_000 },
  );

  if (out.gone) return { filled: [], message: FILL_ROW_GONE };
  await out.orders.publish();
  const o = out.orders;
  const orderInfo = { added: o.added.map((a) => ({ id: a.id, orderNumber: a.orderNumber })), blocked: o.blocked, changed: o.statusChanged + o.datesChanged + o.filled };
  // Only when the orders moved, so the reply is unchanged for a press that touched no order.
  const orders = orderInfo.added.length > 0 || orderInfo.blocked.length > 0 || orderInfo.changed > 0 ? orderInfo : undefined;
  // v4 UI wording §1.5 and §1.7.
  const orderLines = [
    ...o.added.map((a) => `Order #${a.orderNumber} added from the KAM sheet.`),
    ...(o.blocked.length > 0 ? [waitingLine(o.blocked[0].orderNumber, o.blocked[0].missing)] : []),
  ];
  const extra = { ...(out.noTeam.length ? { noTeam: out.noTeam } : {}), ...(out.projectId !== projectId ? { projectId: out.projectId } : {}) };
  if (out.filled.length === 0) {
    const message = orderLines.length > 0 ? orderLines.join(' ') : orders ? 'Order updated from the KAM sheet.' : FILL_NOTHING;
    return { filled: [], message, ...(orders ? { orders } : {}), ...extra };
  }
  for (const send of out.publish) await send();
  // The team first: it is what the button is mostly for.
  const labels = [...out.labels].sort((a, b) => Number(b.startsWith('Operation team')) - Number(a.startsWith('Operation team')));
  return { filled: out.filled, message: [`Filled from the KAM sheet: ${labels.join(', ')}.`, ...orderLines].join(' '), ...(orders ? { orders } : {}), ...extra };
};

export const NO_TEAM_ONLY = 'Only an Operation manager or a Super Admin can sync the projects with no team.';
export type FillAllResult = { checked: number; teamsSet: number; message: string };

/**
 * E2E finding: "sync all" for the projects with no Operation team yet. The status job fills an order's team only;
 * this runs the per-project "Sync from KAM" on every open current-month project with no team, with one sheet read,
 * so each team found is set on the project and its Lead is notified exactly as with the per-project button.
 */
export const kamFillNoTeam = async (actor: Actor, tree: OrgTree): Promise<FillAllResult> => {
  if (actor.systemRole !== 'SUPER_ADMIN' && !workScope(actor, tree).opsManager) throw new AppError(403, NO_TEAM_ONLY);
  // The current tab as the sheet reader finds it; its projects are this month's.
  const sheet = await readSheet();
  const rows = await prisma.project.findMany({
    where: { teamId: null, notInSheetAt: null, sourceId: sheet.tab.source.id, status: { notIn: ['DELIVERED', 'CANCELLED'] } },
    select: { id: true },
  });
  if (rows.length === 0) return { checked: 0, teamsSet: 0, message: 'Every open project has an Operation team.' };
  let teamsSet = 0;
  for (const r of rows) {
    const res = await kamFill(actor, tree, r.id, sheet).catch(() => null);
    if (res?.filled.includes('teamId')) teamsSet += 1;
  }
  const left = rows.length - teamsSet;
  const message = teamsSet === 0 ? `Checked ${rows.length}: Delivered By is still empty or unknown in the KAM sheet.` : `Team set on ${teamsSet} of ${rows.length}.${left ? ` ${left} still have no team in the KAM sheet.` : ''}`;
  return { checked: rows.length, teamsSet, message };
};
