import { getOrgTree } from '../../authz/orgTree';
import { getWaitingHours } from '../../lib/appSettings';
import { prisma } from '../../lib/prisma';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { otherSide, type Side } from './work.access';
import { TICKET_KINDS } from './work.constant';
import { noticeProjectSelect, workNotice } from './work.notify';

// ADR 0037: an item still New after the threshold alerts the receiving side's Leads and Managers, once.
// T-290 (ADR 0060 amends 0037): kinds that open a ticket get the ticket timers instead, so they are left out here.

const HOUR_MS = 60 * 60 * 1000;

/** `projectIds` narrows the run (tests use it so they never touch other data). */
export const sendWaitingAlerts = async (now: Date = new Date(), opts: { projectIds?: string[] } = {}): Promise<number> => {
  const hours = await getWaitingHours();
  const due = await prisma.workItem.findMany({
    where: {
      status: 'NEW',
      cancelledAt: null,
      waitingAlertAt: null,
      kind: { notIn: [...TICKET_KINDS] },
      createdAt: { lte: new Date(now.getTime() - hours * HOUR_MS) },
      project: { status: { not: 'CANCELLED' } },
      ...(opts.projectIds ? { projectId: { in: opts.projectIds } } : {}),
    },
    orderBy: { createdAt: 'asc' },
    take: 500,
    select: { id: true, kind: true, fromSide: true, project: { select: noticeProjectSelect } },
  });
  if (due.length === 0) return 0;
  const tree = await getOrgTree();
  let sent = 0;
  for (const item of due) {
    const from = item.fromSide as Side;
    const publish = await prisma.$transaction(async (tx) => {
      // Guarded: two workers, or a status change in between, cannot send it twice.
      const { count } = await tx.workItem.updateMany({ where: { id: item.id, status: 'NEW', waitingAlertAt: null }, data: { waitingAlertAt: now } });
      if (count !== 1) return null;
      const n = await workNotice(
        tx,
        tree,
        item.project,
        {
          type: NOTIFICATION_TYPE.WORK_WAITING,
          to: [otherSide(from)],
          fromSide: from,
          actorId: null,
          itemId: item.id,
          popup: true,
          leadersOnly: true,
          kind: item.kind,
          phrase: `${hours}h`,
          extra: { hours },
        },
        now,
      );
      return n.publish;
    });
    if (!publish) continue;
    sent += 1;
    await publish();
  }
  return sent;
};
