import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { createSharedRateLimiter, newSharedRateLimitStore } from '../../lib/sharedRateLimit';
import { syncProjectGroupSafely } from '../Conversation/projectGroup';
import { queueFanout } from '../Notification/notification.fanout';
import { applyUpdate, loadLookups, loadProfiles, newProjectNotice, shownProfile } from '../Sync/kam.create';
import { planSync, type ExistingProject } from '../Sync/kam.plan';
import { refreshMirrorSafely } from '../Sync/kam.mirror';
import { SYNC_LOCK_KEY } from '../Sync/kam.sync';
import { canKamFill, workScope } from './work.access';
import { groupsOf, readCurrentTab } from './work.kamImport';
import { projectNotice } from './work.notify';
import { loadProject, sidesOf } from './work.service';
import { syncProjectOrders, waitingLine, syncProjectSelect, type OrderSyncResult } from './work.orderSync';

// ADR 0058 §3: "Sync from KAM" inside a project fills only fields that are empty in the portal, mainly the
// Operation team. It never overwrites a value, never changes the status and never creates anything.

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
    return await fillOne(actor, tree, projectId, sheet);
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
      // T-270 / T-271: the same order step as the job and "Add order to project".
      const noticeP = await tx.project.findUniqueOrThrow({ where: { id: projectId }, select: syncProjectSelect });
      const orders = await syncProjectOrders(tx, tree, { project: noticeP, rows: group.rows, sourceId: tab.source.id, actorId: actor.id, trigger: 'KAM_FILL', now });
      // Only this project is "existing".
      const existing = new Map<string, ExistingProject>([[project.projectKey, project]]);
      // ADR 0083: this project's status and amount follow the sheet; the team is still only filled when blank.
      const plan = planSync(tab.rows, tab.headers, lookupsNow, existing, { statusFollows: true, amountFollows: true });
      const u = plan.updates.find((x) => x.existing.id === projectId);
      if (!u) return { gone: false as const, filled: [] as string[], labels: [] as string[], teamId: null, publish: null, orders };
      const res = await applyUpdate(tx, u, now, shownProfile(profiles));
      const labels = res.filled.map((k) => (k === 'teamId' ? `Operation team (${res.teamName ?? ''})` : (LABEL[k] ?? k)));
      const publish = res.teamFilled ? (await projectNotice(tx, tree, projectId, newProjectNotice(res.teamFilled, res.name), now)).publish : null;
      return { gone: false as const, filled: res.filled, labels, teamId: res.teamFilled, publish, orders };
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
  if (out.filled.length === 0) {
    const message = orderLines.length > 0 ? orderLines.join(' ') : orders ? 'Order updated from the KAM sheet.' : FILL_NOTHING;
    return { filled: [], message, ...(orders ? { orders } : {}) };
  }
  if (out.publish) await out.publish();
  if (out.teamId) {
    await syncProjectGroupSafely(projectId);
    const members = await prisma.membership.findMany({ where: { unitId: out.teamId }, select: { userId: true } });
    await queueFanout({ userIds: members.map((m) => m.userId), event: { type: 'projects_changed', teamId: out.teamId } });
  }
  // The team first: it is what the button is mostly for.
  const labels = [...out.labels].sort((a, b) => Number(b.startsWith('Operation team')) - Number(a.startsWith('Operation team')));
  return { filled: out.filled, message: [`Filled from the KAM sheet: ${labels.join(', ')}.`, ...orderLines].join(' '), ...(orders ? { orders } : {}) };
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
