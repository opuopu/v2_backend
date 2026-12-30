import type { Prisma } from '../../../generated/prisma/client';
import config from '../../config';
import AppError from '../../errors/AppError';
import { registerJob } from '../../jobs/registry';
import { prisma } from '../../lib/prisma';
import { deleteObject } from '../../lib/storage';
import { issuesDue, meetingsDue, removeOldIssues, removeOldMeetings } from './issueMeeting.retention';
import { deliveredBdtDue, removeDeliveredBdt } from '../Work/work.bdtCleanup';
import { bdtUpdatesDue, removeOldBdtUpdates } from '../BdtUpdate/bdtUpdate.service';

// ADR 0104, 0105: how long screenshots and PDFs stay in storage. The days come from the env.
//
//   BDT orders (messages and Sent to client proof)   BDT_RETENTION_DAYS, 30
//   Operation and Sales orders (the same)            MESSAGE_FILE_RETENTION_DAYS, 60
//   issues (raised with, and proof of resolving)     with the issue itself (issueMeeting.retention.ts); a cancelled
//                                                    issue stays, and its files go after ISSUE_MEETING_RETENTION_DAYS
//
// Only images and PDFs, and only the stored file: the message, the issue and the file's name stay. Required order files,
// photos of people, complaint papers and old group chat files are not touched. The same job removes a BDT order with its
// whole conversation after its days (Work/work.bdtCleanup.ts).
//
// ADR 0124: a BDT update (Send update) goes completely BDT_RETENTION_DAYS after it was marked Sent or Delivered: the row,
// its file, its proof and its notifications. A WIP update is never removed by the job.
//
// Direct Clients (ADR 0140): every WhatsApp file (pictures, documents, audio, video) goes DC_FILE_RETENTION_DAYS, 90,
// after it arrived or was sent. The message and the file's name and size stay; the cleared storageKey marks it removed.
//
// Deleting cannot be undone. It is on in production and off elsewhere, where the job only says how much it would delete;
// FILE_RETENTION=true or false decides it by hand.

export const FILE_REMOVED = 'This file is no longer kept. Old screenshots and PDFs are removed after a while.';
/** Files deleted in one run; the rest go the next night. */
const PER_RUN = 2000;
const DAY = 86_400_000;
const daysBefore = (now: Date, days: number) => new Date(now.getTime() - days * DAY);

/** For a download: 410 once the file was removed. */
export const requireKept = (removedAt: Date | string | null | undefined): void => {
  if (removedAt) throw new AppError(410, FILE_REMOVED);
};

const imageOrPdf = { OR: [{ contentType: { startsWith: 'image/' } }, { contentType: 'application/pdf' }] };

type Kind = 'issue' | 'message' | 'proof' | 'screenshot';
type Due = { kind: Kind; id: string; key: string };

/** The files past their days, the oldest first. `only` limits it to some projects (tests). */
export const filesDue = async (now: Date, only?: string[]): Promise<Due[]> => {
  const keep = config.retention_days;
  const before = (days: number) => daysBefore(now, days);
  const cancelled = { status: 'CANCELLED', statusChangedAt: { lt: before(keep.issueMeeting) } } as const;
  const bdt = (await prisma.orgUnit.findFirst({ where: { type: 'DEPARTMENT', departmentKind: 'BDT' }, select: { id: true } }))?.id ?? null;
  const of: Prisma.ProjectWhereInput = only ? { id: { in: only } } : {};
  // Past the longer limit, or past the shorter one on a BDT order.
  const old = (project: (p: Prisma.ProjectWhereInput) => { project: Prisma.ProjectWhereInput } | { item: { project: Prisma.ProjectWhereInput } }) => [
    { createdAt: { lt: before(keep.messageFile) }, ...project(of) },
    ...(bdt ? [{ createdAt: { lt: before(keep.bdt) }, ...project({ AND: [of, { teamId: bdt }] }) }] : []),
  ];
  const [issues, messages, proofs, shots] = await Promise.all([
    prisma.issueAttachment.findMany({
      where: { AND: [imageOrPdf, { removedAt: null, issue: { ...cancelled, ...(only ? { projectId: { in: only } } : {}) } }] },
      orderBy: { createdAt: 'asc' },
      take: PER_RUN,
      select: { id: true, key: true },
    }),
    prisma.workItemAttachment.findMany({
      where: { AND: [imageOrPdf, { removedAt: null }, { OR: old((project) => ({ item: { project } })) as Prisma.WorkItemAttachmentWhereInput[] }] },
      orderBy: { createdAt: 'asc' },
      take: PER_RUN,
      select: { id: true, key: true },
    }),
    prisma.workEvent.findMany({
      where: {
        type: 'TURN_CLEARED',
        AND: [
          { meta: { path: ['proof', 'key'], string_starts_with: 'SENT_PROOF/' } },
          { NOT: { meta: { path: ['proof', 'removed'], equals: true } } },
          { OR: old((project) => ({ project })) as Prisma.WorkEventWhereInput[] },
        ],
      },
      orderBy: { id: 'asc' },
      take: PER_RUN,
      select: { id: true, meta: true },
    }),
    prisma.issueEntry.findMany({
      where: { screenshotUrl: { startsWith: 'ISSUE_SCREENSHOT/' }, ...cancelled, ...(only ? { projectId: { in: only } } : {}) },
      orderBy: { createdAt: 'asc' },
      take: PER_RUN,
      select: { id: true, screenshotUrl: true },
    }),
  ]);
  return [
    ...issues.map((f) => ({ kind: 'issue' as const, ...f })),
    ...messages.map((f) => ({ kind: 'message' as const, ...f })),
    ...proofs.map((e) => ({ kind: 'proof' as const, id: e.id.toString(), key: (e.meta as { proof: { key: string } }).proof.key })),
    ...shots.map((i) => ({ kind: 'screenshot' as const, id: i.id, key: i.screenshotUrl! })),
  ].slice(0, PER_RUN);
};

/** Direct Clients files past their days, the oldest first. `clientIds` limits it to some clients (tests). */
export const dcFilesDue = async (now: Date, clientIds?: string[]): Promise<{ id: string; key: string }[]> => {
  const rows = await prisma.dcAttachment.findMany({
    where: {
      state: 'READY',
      storageKey: { not: null },
      createdAt: { lt: daysBefore(now, config.retention_days.dcFile) },
      ...(clientIds ? { message: { clientId: { in: clientIds } } } : {}),
    },
    orderBy: { createdAt: 'asc' },
    take: PER_RUN,
    select: { id: true, storageKey: true },
  });
  return rows.map((r) => ({ id: r.id, key: r.storageKey! }));
};

/** Deletes the stored file and clears its key; the message and the attachment row stay. */
export const removeOldDcFiles = async (
  now: Date = new Date(),
  opts: { clientIds?: string[]; remove?: (key: string) => Promise<void> } = {},
): Promise<{ removed: number; failed: number }> => {
  const due = await dcFilesDue(now, opts.clientIds);
  const remove = opts.remove ?? deleteObject;
  let removed = 0;
  let failed = 0;
  for (const f of due) {
    try {
      await remove(f.key);
      await prisma.dcAttachment.update({ where: { id: f.id }, data: { storageKey: null } });
      removed++;
    } catch (err) {
      failed++;
      console.error('Removing an old Direct Clients file failed', f.id, (err as Error).message);
    }
  }
  return { removed, failed };
};

/** Marks the row after its file is gone, so a run that stops halfway goes on from there the next time. */
const markRemoved = async (f: Due, now: Date): Promise<void> => {
  if (f.kind === 'issue') await prisma.issueAttachment.update({ where: { id: f.id }, data: { removedAt: now } });
  else if (f.kind === 'message') await prisma.workItemAttachment.update({ where: { id: f.id }, data: { removedAt: now } });
  else if (f.kind === 'screenshot') await prisma.issueEntry.update({ where: { id: f.id }, data: { screenshotUrl: null } });
  else await prisma.$executeRaw`UPDATE "work_events" SET "meta" = jsonb_set("meta"::jsonb, '{proof,removed}', 'true'::jsonb) WHERE "id" = ${BigInt(f.id)}`;
};

export const removeOldFiles = async (now: Date = new Date(), opts: { projectIds?: string[]; remove?: (key: string) => Promise<void> } = {}): Promise<{ removed: number; failed: number }> => {
  const due = await filesDue(now, opts.projectIds);
  const remove = opts.remove ?? deleteObject;
  let removed = 0;
  let failed = 0;
  for (const f of due) {
    try {
      await remove(f.key);
      await markRemoved(f, now);
      removed++;
    } catch (err) {
      failed++;
      console.error('Removing an old file failed', f.kind, f.id, (err as Error).message);
    }
  }
  return { removed, failed };
};

/** Every night at 3:15 (Asia/Dhaka). */
export const FILE_RETENTION_CRON = '15 21 * * *';
export const fileRetention = async (): Promise<void> => {
  const now = new Date();
  const closed = daysBefore(now, config.retention_days.issueMeeting);
  if (!config.file_retention) {
    const [files, orders, issues, meetings, updates, dc] = await Promise.all([
      filesDue(now),
      deliveredBdtDue(now),
      issuesDue(closed),
      meetingsDue(closed),
      bdtUpdatesDue(now, config.retention_days.bdt),
      dcFilesDue(now),
    ]);
    if (files.length || orders.length || issues.length || meetings.length || updates.length || dc.length)
      console.warn(
        `Old files: ${files.length} files, ${dc.length} Direct Clients files, ${orders.length} delivered BDT orders, ${updates.length} sent BDT updates, ${issues.length} resolved issues and ${meetings.length} past meetings are past their days. FILE_RETENTION is off, so they stay.`,
      );
    return;
  }
  const bdt = await removeDeliveredBdt();
  if (bdt.removed || bdt.failed) console.warn(`Delivered BDT orders: ${bdt.removed} removed, ${bdt.failed} failed`);
  const updates = await removeOldBdtUpdates(now, config.retention_days.bdt);
  if (updates.removed || updates.failed) console.warn(`Sent BDT updates: ${updates.removed} removed, ${updates.failed} failed`);
  const issues = await removeOldIssues(closed);
  if (issues.removed || issues.failed) console.warn(`Resolved issues: ${issues.removed} removed, ${issues.failed} failed`);
  const meetings = await removeOldMeetings(closed);
  if (meetings.removed || meetings.failed) console.warn(`Past meetings: ${meetings.removed} removed, ${meetings.failed} failed`);
  const { removed, failed } = await removeOldFiles();
  if (removed || failed) console.warn(`Old files: ${removed} removed, ${failed} failed`);
  const dc = await removeOldDcFiles(now);
  if (dc.removed || dc.failed) console.warn(`Direct Clients files: ${dc.removed} removed, ${dc.failed} failed`);
};
registerJob({ name: 'fileRetention', cron: FILE_RETENTION_CRON, singleton: true, handler: fileRetention });
