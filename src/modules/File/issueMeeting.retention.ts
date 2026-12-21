import type { Prisma } from '../../../generated/prisma/client';
import { prisma } from '../../lib/prisma';
import { deleteObject } from '../../lib/storage';

// ADR 0105: a resolved issue and a past meeting are deleted for good some days later (ISSUE_MEETING_RETENTION_DAYS):
// the row, its files, its lines in the chat and its notifications. No log line stays. An issue counts from the day it
// was resolved, a meeting from its own date. Issues that are open, in WIP, in dispute or cancelled are never picked.

const PER_RUN = 500;
type Opts = { projectIds?: string[]; remove?: (key: string) => Promise<void> };
type Result = { removed: number; failed: number };

const resolvedBefore = (before: Date): Prisma.IssueEntryWhereInput => ({
  status: 'RESOLVED',
  // Issues of the old portal can have no day of resolving; their last change stands for it.
  OR: [{ statusChangedAt: { lt: before } }, { statusChangedAt: null, updatedAt: { lt: before } }],
});
const pastBefore = (before: Date): Prisma.UpdateMeetingWhereInput => ({ scheduledAt: { lt: before } });
const inProjects = (only?: string[]) => (only ? { projectId: { in: only } } : {});

export const issuesDue = (before: Date, only?: string[]) =>
  prisma.issueEntry.findMany({ where: { AND: [resolvedBefore(before), inProjects(only)] }, orderBy: { createdAt: 'asc' }, take: PER_RUN, select: { id: true, projectId: true, screenshotUrl: true } });
export const meetingsDue = (before: Date, only?: string[]) =>
  prisma.updateMeeting.findMany({ where: { AND: [pastBefore(before), inProjects(only)] }, orderBy: { scheduledAt: 'asc' }, take: PER_RUN, select: { id: true, projectId: true } });

/** The chat lines and notifications that name the issue or meeting: they would link to nothing. */
const forget = async (tx: Prisma.TransactionClient, projectId: string | null, key: 'issueId' | 'meetingId', id: string) => {
  if (!projectId) return;
  const types: Prisma.WorkEventWhereInput['type'] = { in: key === 'issueId' ? ['ISSUE_RAISED', 'ISSUE_STATUS'] : ['MEETING_SCHEDULED', 'MEETING_CHANGED', 'MEETING_CANCELLED'] };
  await tx.workEvent.deleteMany({ where: { projectId, type: types, meta: { path: [key], equals: id } } });
  await tx.notification.deleteMany({ where: { projectId, payload: { path: [key], equals: id } } });
};

/** The files go first: if one fails the row stays, and the next night tries again. */
const each = async <T extends { id: string }>(what: string, rows: T[], run: (row: T) => Promise<void>): Promise<Result> => {
  const out = { removed: 0, failed: 0 };
  for (const row of rows) {
    try {
      await run(row);
      out.removed++;
    } catch (err) {
      out.failed++;
      console.error(`Removing an old ${what} failed`, row.id, (err as Error).message);
    }
  }
  return out;
};

export const removeOldIssues = async (before: Date, { projectIds, remove = deleteObject }: Opts = {}): Promise<Result> =>
  each('issue', await issuesDue(before, projectIds), async (issue) => {
    const files = await prisma.issueAttachment.findMany({ where: { issueId: issue.id, removedAt: null }, select: { key: true } });
    for (const f of files) await remove(f.key);
    if (issue.screenshotUrl?.startsWith('ISSUE_SCREENSHOT/')) await remove(issue.screenshotUrl);
    await prisma.$transaction(async (tx) => {
      // Checked again here: someone may have opened it again meanwhile.
      const { count } = await tx.issueEntry.deleteMany({ where: { AND: [{ id: issue.id }, resolvedBefore(before)] } });
      if (count) await forget(tx, issue.projectId, 'issueId', issue.id);
    });
  });

export const removeOldMeetings = async (before: Date, { projectIds, remove = deleteObject }: Opts = {}): Promise<Result> =>
  each('meeting', await meetingsDue(before, projectIds), async (meeting) => {
    const [recording, files] = await Promise.all([
      prisma.meetingRecording.findUnique({ where: { meetingId: meeting.id }, select: { key: true } }),
      prisma.workItemAttachment.findMany({ where: { item: { meetingId: meeting.id }, removedAt: null }, select: { key: true } }),
    ]);
    for (const f of [...files, ...(recording ? [recording] : [])]) await remove(f.key);
    await prisma.$transaction(async (tx) => {
      const still = await tx.updateMeeting.findFirst({ where: { AND: [{ id: meeting.id }, pastBefore(before)] }, select: { id: true } });
      if (!still) return;
      const items = await tx.workItem.findMany({ where: { meetingId: meeting.id }, select: { id: true } });
      await tx.notification.deleteMany({ where: { itemId: { in: items.map((i) => i.id) } } });
      await tx.workItem.deleteMany({ where: { meetingId: meeting.id } });
      await forget(tx, meeting.projectId, 'meetingId', meeting.id);
      await tx.updateMeeting.delete({ where: { id: meeting.id } });
    });
  });
