import { prisma } from '../../lib/prisma';
import { NOTIFICATION_TYPE, type NotificationType } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';

const HOUR = 60 * 60 * 1000;

// Each step fires once a project's deadline is closer than `hours`. The 24 hour step is skipped when
// the 2 hour step already applies, so a late arrival gets one alert, not two.
const STEPS: { type: NotificationType; hours: number; closerThanHours?: number }[] = [
  { type: NOTIFICATION_TYPE.DEADLINE_24H, hours: 24, closerThanHours: 2 },
  { type: NOTIFICATION_TYPE.DEADLINE_2H, hours: 2 },
];

// Not worth an alert once the work is delivered or cancelled.
const FINISHED = ['DELIVERED', 'CANCELLED'] as const;

/**
 * Tells each project's assignees and the Leader and Co-leader of each of its Operation teams (the main team and,
 * ADR 0142, its extra teams) that the deadline is near (KAM-25).
 * Safe to run often: an alert already sent for the same person, project and deadline is not sent again,
 * and a deadline that moves later is alerted again for the new time.
 */
export const sendDeadlineAlerts = async (now: Date = new Date()): Promise<number> => {
  const projects = await prisma.project.findMany({
    where: {
      source: { isCurrent: true },
      notInSheetAt: null,
      status: { notIn: [...FINISHED] },
      deadlineAt: { gt: now, lte: new Date(now.getTime() + 24 * HOUR) },
    },
    select: {
      id: true,
      orderNumber: true,
      teamId: true,
      deadlineAt: true,
      assignees: { select: { userId: true } },
      extraTeams: { select: { teamId: true } },
    },
  });
  // ADR 0142: extra teams count only while the project has a main team, as everywhere else.
  const teamsOf = (p: (typeof projects)[number]): string[] => (p.teamId ? [...new Set([p.teamId, ...p.extraTeams.map((t) => t.teamId)])] : []);
  if (projects.length === 0) return 0;

  const [leaders, sent] = await Promise.all([
    prisma.membership.findMany({
      where: { unitId: { in: [...new Set(projects.flatMap(teamsOf))] }, position: { in: ['HEAD', 'DEPUTY'] } },
      select: { userId: true, unitId: true },
    }),
    prisma.notification.findMany({
      where: {
        type: { in: STEPS.map((s) => s.type) },
        createdAt: { gte: new Date(now.getTime() - 48 * HOUR) },
      },
      select: { recipientId: true, type: true, payload: true },
    }),
  ]);
  const already = new Set(
    sent.map((n) => {
      const p = n.payload as { projectId?: string; deadlineAt?: string };
      return `${n.type}:${p.projectId}:${p.deadlineAt}:${n.recipientId}`;
    }),
  );

  const publishers: (() => Promise<void>)[] = [];
  let created = 0;
  // One transaction per project, so a slow or failing project does not drop every other project's alerts.
  for (const project of projects) {
    const deadline = project.deadlineAt!;
    const left = deadline.getTime() - now.getTime();
    const people = [
      ...new Set([
        ...project.assignees.map((a) => a.userId),
        ...leaders.filter((l) => teamsOf(project).includes(l.unitId)).map((l) => l.userId),
      ]),
    ];
    try {
      const mine = await prisma.$transaction(async (tx) => {
        const out: { publish: () => Promise<void>; count: number }[] = [];
        for (const step of STEPS) {
          if (left > step.hours * HOUR) continue;
          if (step.closerThanHours && left <= step.closerThanHours * HOUR) continue;
          const deadlineText = deadline.toISOString();
          const recipients = people.filter((id) => !already.has(`${step.type}:${project.id}:${deadlineText}:${id}`));
          if (recipients.length === 0) continue;
          const { publish } = await notify(tx, recipients, step.type, {
            projectId: project.id,
            orderNumber: project.orderNumber,
            deadlineAt: deadlineText,
          });
          out.push({ publish, count: recipients.length });
        }
        return out;
      });
      for (const m of mine) {
        publishers.push(m.publish);
        created += m.count;
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('Deadline alert failed', JSON.stringify({ projectId: project.id, error: (err as Error).name }));
    }
  }
  await Promise.all(publishers.map((publish) => publish()));
  return created;
};
