import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import {
  canAppointComplaintManager,
  canChangeComplaintStatus,
  canReadComplaints,
  isLive,
  isWriter,
} from '../../authz/rules';
import type { Actor } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { safeUserSelect, toSafeUser, type SafeUserRow } from '../../lib/safeUser';
import { sanitizeRichText, stripTags } from '../../lib/sanitize';
import { buildMeta, getPagination } from '../../utils/pagination';
import { parseKey, registerDownloadCheck } from '../File/file.service';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import type { ComplaintStatusValue, CreateComplaintInput, ListComplaintsQuery } from './complaint.validation';

const FORBIDDEN = 'You are not allowed to do this';
const NOT_FOUND = 'Complaint not found.';
const MAX_PAGE = 50;
const KEY_ATTEMPTS = 5;
const FINAL: ComplaintStatusValue[] = ['RESOLVED', 'REJECTED'];
const user = { select: safeUserSelect } as const;

const select = {
  id: true,
  uniqueId: true,
  subject: true,
  message: true,
  priority: true,
  status: true,
  supportingDocs: true,
  creator: user,
  resolvedBy: user,
  resolvedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ComplaintSelect;

type Row = Prisma.ComplaintGetPayload<{ select: typeof select }>;
const person = (row: SafeUserRow | null) => (row ? toSafeUser(row) : null);

const view = (r: Row) => ({
  id: r.id,
  uniqueId: r.uniqueId,
  subject: r.subject,
  message: r.message,
  priority: r.priority,
  status: r.status,
  supportingDocs: r.supportingDocs,
  creator: person(r.creator),
  resolvedBy: person(r.resolvedBy),
  resolvedAt: r.resolvedAt,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

const isUniqueViolation = (err: unknown): boolean => (err as { code?: string } | null)?.code === 'P2002';

const generateNumber = async (tx: Prisma.TransactionClient): Promise<string> => {
  for (let i = 0; i < KEY_ATTEMPTS; i += 1) {
    const id = `SC-${Math.floor(100000 + Math.random() * 900000)}`;
    if (!(await tx.complaint.findUnique({ where: { uniqueId: id }, select: { id: true } }))) return id;
  }
  throw new AppError(503, 'Could not create a complaint number. Please try again.');
};

/** Any active person can raise a complaint. Documents must be the caller's own COMPLAINT_DOC uploads. */
export const createComplaint = async (actor: Actor, input: CreateComplaintInput) => {
  if (!isWriter(actor)) throw new AppError(403, FORBIDDEN);
  const subject = stripTags(input.subject);
  const message = sanitizeRichText(input.message);
  if (!subject || !message) throw new AppError(400, 'Subject and message are required.');
  const docs = [...new Set(input.supportingDocs)];
  for (const key of docs) {
    const parsed = parseKey(key);
    if (!parsed || parsed.purpose !== 'COMPLAINT_DOC' || parsed.uploaderId !== actor.id) {
      throw new AppError(400, 'A supporting document is not a valid upload.');
    }
  }

  for (let attempt = 1; ; attempt += 1) {
    try {
      const { complaint, publish } = await prisma.$transaction(async (tx) => {
        const created = await tx.complaint.create({
          data: {
            uniqueId: await generateNumber(tx),
            subject,
            message,
            priority: input.priority,
            supportingDocs: docs,
            creatorId: actor.id,
          },
          select,
        });
        await writeAudit(tx, {
          entity: 'COMPLAINT',
          entityId: created.id,
          action: 'CREATE',
          actorId: actor.id,
          meta: { uniqueId: created.uniqueId, priority: created.priority },
        });
        // Managers learn a complaint arrived; the text stays out of the notification.
        const managers = await tx.complaintManager.findMany({
          where: { user: { accountStatus: 'ACTIVE', deletedAt: null } },
          select: { userId: true },
        });
        const n = await notify(
          tx,
          managers.map((m) => m.userId).filter((id) => id !== actor.id),
          NOTIFICATION_TYPE.COMPLAINT_CREATED,
          { complaintId: created.id, uniqueId: created.uniqueId, priority: created.priority },
        );
        return { complaint: created, publish: n.publish };
      });
      await publish();
      return view(complaint);
    } catch (err) {
      if (isUniqueViolation(err) && attempt < KEY_ATTEMPTS) continue;
      throw err;
    }
  }
};

const page = async (where: Prisma.ComplaintWhereInput, query: ListComplaintsQuery) => {
  const { page: p, limit, skip, take } = getPagination({ page: query.page, limit: Math.min(query.limit, MAX_PAGE) });
  const [rows, total] = await Promise.all([
    prisma.complaint.findMany({ where, select, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip, take }),
    prisma.complaint.count({ where }),
  ]);
  return { data: rows.map(view), meta: buildMeta(p, limit, total) };
};

const filters = (q: ListComplaintsQuery): Prisma.ComplaintWhereInput => ({
  ...(q.status.length > 0 ? { status: { in: q.status } } : {}),
  ...(q.priority.length > 0 ? { priority: { in: q.priority } } : {}),
});

/** The caller's own complaints. */
export const listMine = async (actor: Actor, query: ListComplaintsQuery) => {
  if (!isLive(actor)) throw new AppError(403, FORBIDDEN);
  return page({ creatorId: actor.id, ...filters(query) }, query);
};

/** Every complaint. Complaint managers only. */
export const listAll = async (actor: Actor, query: ListComplaintsQuery) => {
  if (!canReadComplaints(actor)) throw new AppError(403, FORBIDDEN);
  return page(filters(query), query);
};

/** The creator reads their own; a complaint manager reads any. Anyone else is told it does not exist. */
export const getComplaint = async (actor: Actor, id: string) => {
  const row = await prisma.complaint.findUnique({ where: { id }, select: { ...select, creatorId: true } });
  if (!row || !isLive(actor) || (row.creatorId !== actor.id && !canReadComplaints(actor))) {
    throw new AppError(404, NOT_FOUND);
  }
  return view(row);
};

export const changeStatus = async (actor: Actor, id: string, status: ComplaintStatusValue) => {
  if (!canChangeComplaintStatus(actor)) throw new AppError(403, FORBIDDEN);
  const before = await prisma.complaint.findUnique({
    where: { id },
    select: { id: true, status: true, creatorId: true, uniqueId: true },
  });
  if (!before) throw new AppError(404, NOT_FOUND);
  if (FINAL.includes(before.status)) throw new AppError(400, 'Cannot update status of a resolved or rejected complaint.');
  if (before.status === status) throw new AppError(400, 'The complaint already has this status.');

  const { complaint, publish } = await prisma.$transaction(async (tx) => {
    const closing = FINAL.includes(status);
    const updated = await tx.complaint.update({
      where: { id },
      data: { status, resolvedById: closing ? actor.id : null, resolvedAt: closing ? new Date() : null },
      select,
    });
    await writeAudit(tx, {
      entity: 'COMPLAINT',
      entityId: id,
      action: 'STATUS_CHANGE',
      actorId: actor.id,
      changes: { before: { status: before.status }, after: { status } },
      meta: { uniqueId: before.uniqueId },
    });
    const n = await notify(tx, [before.creatorId], NOTIFICATION_TYPE.COMPLAINT_STATUS_CHANGED, {
      complaintId: id,
      uniqueId: before.uniqueId,
      status,
    });
    return { complaint: updated, publish: n.publish };
  });
  await publish();
  return view(complaint);
};

/** Only the person who raised it can delete it. */
export const deleteComplaint = async (actor: Actor, id: string): Promise<void> => {
  const row = await prisma.complaint.findUnique({ where: { id }, select: { creatorId: true, uniqueId: true } });
  if (!row || row.creatorId !== actor.id) throw new AppError(row ? 403 : 404, row ? FORBIDDEN : NOT_FOUND);
  if (!isWriter(actor)) throw new AppError(403, FORBIDDEN);
  await prisma.$transaction(async (tx) => {
    await tx.complaint.delete({ where: { id } });
    await writeAudit(tx, {
      entity: 'COMPLAINT',
      entityId: id,
      action: 'DELETE',
      actorId: actor.id,
      meta: { uniqueId: row.uniqueId },
    });
  });
};

// ───────────────────────── Complaint managers ─────────────────────────

export const listManagers = async (actor: Actor) => {
  if (!canAppointComplaintManager(actor)) throw new AppError(403, FORBIDDEN);
  const rows = await prisma.complaintManager.findMany({
    select: { createdAt: true, user: user },
    orderBy: { createdAt: 'asc' },
  });
  return rows.map((r) => ({ ...toSafeUser(r.user), appointedAt: r.createdAt }));
};

export const addManager = async (actor: Actor, userId: string): Promise<void> => {
  if (!canAppointComplaintManager(actor)) throw new AppError(403, FORBIDDEN);
  const target = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, accountStatus: true, deletedAt: true },
  });
  if (!target || target.deletedAt !== null) throw new AppError(404, 'User not found.');
  if (target.accountStatus !== 'ACTIVE') throw new AppError(400, 'Only an active user can be a complaint manager.');
  if (await prisma.complaintManager.findUnique({ where: { userId }, select: { id: true } })) {
    throw new AppError(409, 'User is already a complaint manager.');
  }
  await prisma.$transaction(async (tx) => {
    await tx.complaintManager.create({ data: { userId } });
    await writeAudit(tx, {
      entity: 'COMPLAINT',
      entityId: userId,
      action: 'CREATE',
      actorId: actor.id,
      meta: { complaintManager: true },
    });
  });
};

export const removeManager = async (actor: Actor, userId: string): Promise<void> => {
  if (!canAppointComplaintManager(actor)) throw new AppError(403, FORBIDDEN);
  if (!(await prisma.complaintManager.findUnique({ where: { userId }, select: { id: true } }))) {
    throw new AppError(404, 'User is not a complaint manager.');
  }
  await prisma.$transaction(async (tx) => {
    await tx.complaintManager.delete({ where: { userId } });
    await writeAudit(tx, {
      entity: 'COMPLAINT',
      entityId: userId,
      action: 'DELETE',
      actorId: actor.id,
      meta: { complaintManager: true },
    });
  });
};

// A complaint's documents open for whoever uploaded them, and for complaint managers only while
// the key is attached to a real complaint.
registerDownloadCheck('COMPLAINT_DOC', async (actor, file) => {
  if (!isLive(actor)) return false;
  if (actor.id === file.uploaderId) return true;
  if (!canReadComplaints(actor)) return false;
  const attached = await prisma.complaint.findFirst({ where: { supportingDocs: { has: file.key } }, select: { id: true } });
  return attached !== null;
});
