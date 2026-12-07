import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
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

export const kamFill = async (actor: Actor, tree: OrgTree, projectId: string): Promise<FillResult> => {
  const scope = workScope(actor, tree);
  const p = await loadProject(scope, projectId, { noTeam: true });
  if (!canKamFill(actor, scope, sidesOf(p))) throw new AppError(403, 'You are not allowed to sync this project from KAM');

  const tab = await readCurrentTab();
  // ADR 0060 §3.2: the one sheet read also refreshes the KAM mirror.
  await refreshMirrorSafely(tab.source.id, tab.rows, tab.headers.columns);
  const lookups = await loadLookups();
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
      // Only this project is "existing", and the status never follows here.
      const existing = new Map<string, ExistingProject>([[project.projectKey, project]]);
      const plan = planSync(tab.rows, tab.headers, lookupsNow, existing, { statusFollows: false });
      const u = plan.updates.find((x) => x.existing.id === projectId);
      if (!u) return { gone: false as const, filled: [] as string[], labels: [] as string[], teamId: null, publish: null, orders };
      const res = await applyUpdate(tx, { ...u, status: null }, now, shownProfile(profiles));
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
