import { registerJob } from '../../jobs/registry';
import { getOrgTree } from '../../authz/orgTree';
import { departmentKindOf } from '../../authz/rules';
import type { Actor } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { projectWhere, workScope } from '../Work/work.access';

// ADR 0102 §21: no reminder per issue. Every 4 hours in the daytime each person in Operation gets one line with how
// many issues are open and in WIP on the projects they see: a member their own, a Leader the team's, an Operation
// Manager the teams under them. The total is the Open tab of their Issues page. Nobody is told about zero issues.

/** 10:00, 14:00 and 18:00, Asia/Dhaka (the registry's default zone). */
export const ISSUE_REMINDER_CRON = '0 10,14,18 * * *';
/** A run that is tried again does not tell the same person twice. */
const REPEAT_GAP_MS = 2 * 3_600_000;

const issues = (n: number) => `${n} ${n === 1 ? 'issue is' : 'issues are'}`;
export const reminderText = (open: number, wip: number): string =>
  `${open && wip ? `${issues(open)} open and ${wip} in WIP` : open ? `${issues(open)} open` : `${issues(wip)} in WIP`}. Don't forget to close ${open + wip === 1 ? 'it' : 'them'}.`;

export const runIssueReminder = async (now: Date = new Date(), opts: { userIds?: string[] } = {}): Promise<{ sent: number }> => {
  const tree = await getOrgTree();
  const opsUnits = [...tree.keys()].filter((id) => departmentKindOf(tree, id) === 'OPERATION');
  const people = await prisma.user.findMany({
    where: {
      accountStatus: 'ACTIVE',
      deletedAt: null,
      systemRole: 'USER',
      memberships: { some: { unitId: { in: opsUnits } } },
      ...(opts.userIds ? { id: { in: opts.userIds } } : {}),
    },
    select: { id: true, memberships: { select: { unitId: true, position: true } } },
  });
  const type = NOTIFICATION_TYPE.ISSUES_OPEN;
  const told = await prisma.notification.findMany({ where: { type, recipientId: { in: people.map((p) => p.id) }, createdAt: { gt: new Date(now.getTime() - REPEAT_GAP_MS) } }, select: { recipientId: true } });
  const skip = new Set(told.map((t) => t.recipientId));

  let sent = 0;
  for (const p of people) {
    if (skip.has(p.id)) continue;
    const actor: Actor = { id: p.id, systemRole: 'USER', accountStatus: 'ACTIVE', deleted: false, memberships: p.memberships, toolPermissions: [], isComplaintManager: false };
    const project = projectWhere(workScope(actor, tree), { followers: false });
    const groups = await prisma.issueEntry.groupBy({ by: ['status'], where: { status: { in: ['OPEN', 'WIP', 'DISPUTE'] }, project }, _count: { _all: true } });
    const wip = groups.find((g) => g.status === 'WIP')?._count._all ?? 0;
    const open = groups.reduce((n, g) => n + g._count._all, 0) - wip;
    if (open + wip === 0) continue;
    const text = reminderText(open, wip);
    const { publish } = await prisma.$transaction(async (tx) => {
      // Only the newest reminder stays unread, so they do not pile up over a day off.
      await tx.notification.updateMany({ where: { recipientId: p.id, type, readAt: null }, data: { readAt: now } });
      return notify(tx, [p.id], type, { text, open, wip }, { push: { userIds: [p.id], notice: { title: 'Open issues', body: text, tag: 'issues-open', url: '/issues', type } } });
    });
    await publish();
    sent++;
  }
  return { sent };
};

// The worker imports this file, so the job registers there and nowhere else.
registerJob({
  name: 'issueReminder',
  cron: ISSUE_REMINDER_CRON,
  singleton: true,
  handler: async () => {
    await runIssueReminder();
  },
});
