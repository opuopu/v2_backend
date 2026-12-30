import type { Prisma } from '../../../generated/prisma/client';
import config from '../../config';
import AppError from '../../errors/AppError';
import { registerJob } from '../../jobs/registry';
import { prisma } from '../../lib/prisma';
import { deleteObject, listObjects } from '../../lib/storage';
import { FILE_REMOVED } from './file.kept';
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
// A file that fails to delete is passed over, so it never holds back the newer ones; 50 failures in a row end the run
// (the store is likely down). Uploads that were never sent (direct-clients/{client}/up/...) go after a day.
//
// Deleting cannot be undone. It is on in production and off elsewhere, where the job only says how much it would delete;
// FILE_RETENTION=true or false decides it by hand.

export { FILE_REMOVED };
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

type DcDue = { id: string; key: string; createdAt: Date };

/** Direct Clients files past their days, the oldest first, after `after`. `clientIds` limits it to some clients (tests). */
export const dcFilesDue = async (now: Date, clientIds?: string[], after?: DcDue, take = PER_RUN): Promise<DcDue[]> => {
  const rows = await prisma.dcAttachment.findMany({
    where: {
      state: 'READY',
      storageKey: { not: null },
      createdAt: { lt: daysBefore(now, config.retention_days.dcFile) },
      ...(clientIds ? { message: { clientId: { in: clientIds } } } : {}),
      ...(after ? { OR: [{ createdAt: { gt: after.createdAt } }, { createdAt: after.createdAt, id: { gt: after.id } }] } : {}),
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take,
    select: { id: true, storageKey: true, createdAt: true },
  });
  return rows.map((r) => ({ id: r.id, key: r.storageKey!, createdAt: r.createdAt }));
};

/** Failures in a row that end a run. */
const STOP_AFTER = 50;

/** Deletes the stored file and clears its key; the message and the attachment row stay. */
export const removeOldDcFiles = async (
  now: Date = new Date(),
  opts: { clientIds?: string[]; remove?: (key: string) => Promise<void>; page?: number } = {},
): Promise<{ removed: number; failed: number }> => {
  const remove = opts.remove ?? deleteObject;
  let removed = 0;
  let failed = 0;
  let inARow = 0;
  let after: DcDue | undefined;
  for (let tried = 0; removed < PER_RUN && tried < 3 * PER_RUN; ) {
    const due = await dcFilesDue(now, opts.clientIds, after, opts.page ?? 500);
    if (!due.length) break;
    for (const f of due) {
      if (removed >= PER_RUN) break;
      tried++;
      after = f;
      try {
        await remove(f.key);
        await prisma.dcAttachment.update({ where: { id: f.id }, data: { storageKey: null } });
        removed++;
        inARow = 0;
      } catch (err) {
        failed++;
        console.error('Removing an old Direct Clients file failed', f.id, (err as Error).message);
        if (++inARow >= STOP_AFTER) {
          console.warn(`Direct Clients files: ${STOP_AFTER} failures in a row, the rest wait for the next night`);
          return { removed, failed };
        }
      }
    }
  }
  return { removed, failed };
};

type Lister = (prefix: string, next?: string) => Promise<{ items: { key: string; lastModified: Date }[]; next?: string }>;
const UNSENT = /^direct-clients\/[^/]+\/up\//;

/**
 * Uploads to a Direct Clients chat that no message holds, a day after the upload. `dry` only counts them.
 * `prefix` narrows the list (tests).
 */
export const removeDcUnsentUploads = async (
  now: Date = new Date(),
  opts: { list?: Lister; remove?: (key: string) => Promise<void>; dry?: boolean; prefix?: string } = {},
): Promise<{ removed: number; failed: number }> => {
  const list = opts.list ?? listObjects;
  const remove = opts.remove ?? deleteObject;
  const before = now.getTime() - DAY;
  let removed = 0;
  let failed = 0;
  let next: string | undefined;
  for (let pages = 0; pages < 200 && removed + failed < PER_RUN; pages++) {
    const page = await list(opts.prefix ?? 'direct-clients/', next);
    const old = page.items.filter((o) => UNSENT.test(o.key) && o.lastModified.getTime() < before);
    if (old.length) {
      const held = new Set(
        (await prisma.dcAttachment.findMany({ where: { storageKey: { in: old.map((o) => o.key) } }, select: { storageKey: true } })).map((r) => r.storageKey),
      );
      for (const o of old) {
        if (held.has(o.key) || removed + failed >= PER_RUN) continue;
        if (opts.dry) {
          removed++;
          continue;
        }
        try {
          await remove(o.key);
          removed++;
        } catch (err) {
          failed++;
          console.error('Removing an unsent Direct Clients upload failed', o.key, (err as Error).message);
        }
      }
    }
    next = page.next;
    if (!next) break;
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
    const unsent = await removeDcUnsentUploads(now, { dry: true }).catch(() => ({ removed: 0, failed: 0 }));
    if (unsent.removed) console.warn(`Direct Clients: ${unsent.removed} unsent uploads are over a day old. FILE_RETENTION is off, so they stay.`);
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
  const unsent = await removeDcUnsentUploads(now).catch((err: Error) => {
    console.error('Listing unsent Direct Clients uploads failed', err.message);
    return { removed: 0, failed: 0 };
  });
  if (unsent.removed || unsent.failed) console.warn(`Unsent Direct Clients uploads: ${unsent.removed} removed, ${unsent.failed} failed`);
};
registerJob({ name: 'fileRetention', cron: FILE_RETENTION_CRON, singleton: true, handler: fileRetention });
