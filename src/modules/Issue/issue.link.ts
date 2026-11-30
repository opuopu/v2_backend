import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { recipientsFor } from './issue.service';

/**
 * Attaches issues raised for an Order ID that was not in the sheet to the project that has since synced in
 * (ISS-03), refreshes the columns that follow the project, and tells the team once. Safe to run twice:
 * a linked issue has a project and is not picked up again.
 */
export const linkIssues = async (): Promise<number> => {
  const waiting = await prisma.issueEntry.findMany({
    where: { projectId: null },
    select: { id: true, orderNumber: true, createdById: true },
  });
  if (waiting.length === 0) return 0;

  const projects = await prisma.project.findMany({
    where: { orderNumber: { in: [...new Set(waiting.map((w) => w.orderNumber))] } },
    select: {
      id: true,
      orderNumber: true,
      teamId: true,
      serviceLineId: true,
      valueCents: true,
      deadlineAt: true,
      serviceLine: { select: { name: true } },
      assignees: { select: { userId: true } },
    },
  });
  const byOrder = new Map(projects.filter((p) => p.orderNumber !== null && p.serviceLine !== null).map((p) => [p.orderNumber, p]));

  let linked = 0;
  for (const issue of waiting) {
    const project = byOrder.get(issue.orderNumber);
    if (!project || !project.serviceLineId) continue;
    const serviceLineId = project.serviceLineId;
    const recipients = await recipientsFor({ serviceLineId, teamId: project.teamId }, project.assignees.map((a) => a.userId), [], '');
    const publish = await prisma.$transaction(async (tx) => {
      // The projectId filter makes a second runner a no-op for this row.
      const done = await tx.issueEntry.updateMany({
        where: { id: issue.id, projectId: null },
        data: {
          projectId: project.id,
          sbu: project.serviceLine?.name ?? null,
          valueCents: project.valueCents,
          deadlineAt: project.deadlineAt,
          teamId: project.teamId,
          serviceLineId,
          version: { increment: 1 },
        },
      });
      if (done.count === 0) return null;
      await tx.issueActivity.create({
        // History needs a person; the entry is marked automatic and credited to whoever raised the issue.
        data: {
          issueId: issue.id,
          type: 'ISSUE_UPDATED',
          actorId: issue.createdById,
          meta: { automatic: true, linkedProjectId: project.id },
        },
      });
      await writeAudit(tx, {
        entity: 'ISSUE',
        entityId: issue.id,
        action: 'UPDATE',
        actorId: null,
        changes: { linkedProjectId: project.id },
      });
      const sent = await notify(tx, recipients, NOTIFICATION_TYPE.ISSUE_LINKED, {
        issueId: issue.id,
        orderNumber: issue.orderNumber,
        projectId: project.id,
      });
      return sent.publish;
    });
    if (publish) {
      await publish();
      linked += 1;
    }
  }
  return linked;
};
