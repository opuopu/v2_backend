import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import {
  canAddSalesNote,
  canCreateUpdateEntry,
  canEditUpdateEntry,
  canMarkSent,
  canTlCheck,
  isSalesMember,
  isSuperAdmin,
  isWriter,
} from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import { homeUnits } from '../../lib/homeUnits';
import { safeUserSelect, toSafeUser, type SafeUserRow } from '../../lib/safeUser';
import { sanitizeRichText, stripTags } from '../../lib/sanitize';
import { buildMeta, getPagination } from '../../utils/pagination';
import { parseKey } from '../File/file.service';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { DAY_OFFSET, STATION_UPDATE_REQUIRED_MESSAGE } from './updateSheet.constant';
import type { EntryBody, ListEntriesQuery } from './updateSheet.validation';

const FORBIDDEN = 'You are not allowed to do this';
const NOT_FOUND = 'Update sheet entry not found';

const user = { select: safeUserSelect } as const;

const select = {
  id: true,
  clientName: true,
  orderNumber: true,
  message: true,
  attachments: true,
  opsComment: true,
  salesComment: true,
  updateTo: true,
  reference: true,
  profile: { select: { id: true, name: true } },
  teamId: true,
  serviceLineId: true,
  createdBy: user,
  editedAt: true,
  tlCheckedBy: user,
  tlCheckedAt: true,
  doneBy: user,
  sentAt: true,
  createdAt: true,
} as const;

type EntryRow = Prisma.UpdateSheetEntryGetPayload<{ select: typeof select }>;

const person = (row: SafeUserRow | null) => (row ? toSafeUser(row) : null);

const view = (r: EntryRow) => ({
  id: r.id,
  clientName: r.clientName,
  orderNumber: r.orderNumber,
  message: r.message,
  attachments: r.attachments,
  opsComment: r.opsComment,
  salesComment: r.salesComment,
  updateTo: r.updateTo,
  reference: r.reference,
  profile: r.profile,
  teamId: r.teamId,
  serviceLineId: r.serviceLineId,
  createdBy: person(r.createdBy),
  editedAt: r.editedAt,
  tlCheckedBy: person(r.tlCheckedBy),
  tlCheckedAt: r.tlCheckedAt,
  doneBy: person(r.doneBy),
  sentAt: r.sentAt,
  createdAt: r.createdAt,
});

/** A sales person must have submitted a station update before using the sheet. */
const requireStationAccess = async (actor: Actor, tree: OrgTree): Promise<void> => {
  if (isSuperAdmin(actor) || !isSalesMember(actor, tree)) return;
  const assignment = await prisma.stationAssignment.findFirst({ where: { userId: actor.id }, select: { id: true } });
  if (!assignment) throw new AppError(403, STATION_UPDATE_REQUIRED_MESSAGE);
};

const loadRef = async (id: string) => {
  const ref = await prisma.updateSheetEntry.findUnique({
    where: { id },
    select: { id: true, createdById: true, teamId: true, serviceLineId: true, attachments: true, tlCheckedById: true },
  });
  if (!ref) throw new AppError(404, NOT_FOUND);
  return ref;
};

const day = (value: string, end: boolean): Date =>
  /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T${end ? '23:59:59.999' : '00:00:00.000'}${DAY_OFFSET}`)
    : new Date(value);

const range = (from?: string, to?: string): Prisma.DateTimeFilter | undefined => {
  const f = from && from !== 'All' ? from : undefined;
  const t = to && to !== 'All' ? to : undefined;
  if (f && t) return { gte: day(f, false), lte: day(t, true) };
  if (f) return /^\d{4}-\d{2}-\d{2}$/.test(f) ? { gte: day(f, false), lte: day(f, true) } : { gte: new Date(f) };
  if (t) return { lte: day(t, true) };
  return undefined;
};

const buildWhere = (q: ListEntriesQuery): Prisma.UpdateSheetEntryWhereInput => {
  const where: Prisma.UpdateSheetEntryWhereInput = {};
  if (q.profileId && q.profileId.length > 0 && !q.profileId.includes('All')) where.profileId = { in: q.profileId };
  if (q.updateTo && q.updateTo !== 'All') where.updateTo = q.updateTo;
  if (q.clientName) where.clientName = { contains: q.clientName, mode: 'insensitive' };
  if (q.orderNumber) where.orderNumber = { contains: q.orderNumber, mode: 'insensitive' };
  if (q.tl === 'tlChecked') where.tlCheckedById = { not: null };
  if (q.tl === 'notTlCheck') where.tlCheckedById = null;
  if (q.done === 'done') where.doneById = { not: null };
  if (q.done === 'notDone') where.doneById = null;
  if (q.done === 'concern') {
    where.salesComment = { not: '' };
    where.doneById = null;
  }
  const created = range(q.createdFrom, q.createdTo);
  if (created) where.createdAt = created;
  const sent = range(q.sentFrom, q.sentTo);
  if (sent) where.sentAt = sent;
  if (q.serviceLineId && q.serviceLineId !== 'All') where.serviceLineId = q.serviceLineId;
  return where;
};

export const getEntry = async (actor: Actor, tree: OrgTree, id: string) => {
  await requireStationAccess(actor, tree);
  const row = await prisma.updateSheetEntry.findUnique({ where: { id }, select });
  if (!row) throw new AppError(404, NOT_FOUND);
  return view(row);
};

export const listEntries = async (actor: Actor, tree: OrgTree, query: ListEntriesQuery) => {
  await requireStationAccess(actor, tree);
  const { page, limit, skip, take } = getPagination(query);
  const where = buildWhere(query);
  const [rows, total] = await Promise.all([
    prisma.updateSheetEntry.findMany({ where, select, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip, take }),
    prisma.updateSheetEntry.count({ where }),
  ]);
  return { data: rows.map(view), meta: buildMeta(page, limit, total) };
};

/** Cleans the body. The attachment must be the caller's own upload for this purpose. */
const cleanBody = (actor: Actor, body: EntryBody, existingAttachment: string | null) => {
  const message = sanitizeRichText(body.message);
  if (!message) throw new AppError(400, 'Please write your message here');
  if (body.attachments && body.attachments !== existingAttachment) {
    const key = parseKey(body.attachments);
    if (!key || key.purpose !== 'UPDATE_SHEET_ATTACHMENT' || key.uploaderId !== actor.id) {
      throw new AppError(400, 'The attachment is not a valid upload');
    }
  }
  return {
    clientName: stripTags(body.clientName),
    orderNumber: stripTags(body.orderNumber),
    message,
    attachments: body.attachments ?? null,
    opsComment: body.opsComment ? stripTags(body.opsComment) : null,
    salesComment: body.salesComment ? stripTags(body.salesComment) : null,
    updateTo: body.updateTo,
    profileId: body.profileId,
  };
};

export const createEntry = async (actor: Actor, tree: OrgTree, body: EntryBody) => {
  if (!canCreateUpdateEntry(actor, tree)) throw new AppError(403, FORBIDDEN);
  await requireStationAccess(actor, tree);
  const data = cleanBody(actor, body, null);
  const profile = await prisma.profile.findUnique({ where: { id: data.profileId }, select: { id: true, isActive: true } });
  if (!profile) throw new AppError(404, 'Profile not found');
  if (!profile.isActive) throw new AppError(400, 'This profile is not active');
  const { teamId, serviceLineId } = homeUnits(actor, tree);
  if (!serviceLineId) throw new AppError(400, 'Unable to create entry because your service association is missing.');

  const { entry, publish } = await prisma.$transaction(async (tx) => {
    const created = await tx.updateSheetEntry.create({
      data: { ...data, teamId, serviceLineId, createdById: actor.id },
      select,
    });
    await tx.updateActivity.create({ data: { entryId: created.id, type: 'ENTRY_CREATED', actorId: actor.id } });
    const sellers = await tx.stationAssignmentProfile.findMany({
      where: { profileId: data.profileId, assignment: { user: { accountStatus: 'ACTIVE', deletedAt: null } } },
      select: { assignment: { select: { userId: true } } },
    });
    const n = await notify(
      tx,
      sellers.map((s) => s.assignment.userId),
      NOTIFICATION_TYPE.UPDATE_SHEET_CREATED,
      {
        updateSheetId: created.id,
        clientName: created.clientName,
        orderNumber: created.orderNumber,
        profileId: created.profile.id,
        profileName: created.profile.name,
        createdBy: toSafeUser(created.createdBy).name,
      },
    );
    return { entry: created, publish: n.publish };
  });
  await publish();
  return view(entry);
};

export const updateEntry = async (actor: Actor, tree: OrgTree, id: string, body: EntryBody) => {
  await requireStationAccess(actor, tree);
  const ref = await loadRef(id);
  if (!canEditUpdateEntry(actor, tree, ref)) throw new AppError(403, FORBIDDEN);
  const data = cleanBody(actor, body, ref.attachments);
  const profile = await prisma.profile.findUnique({ where: { id: data.profileId }, select: { id: true } });
  if (!profile) throw new AppError(404, 'Profile not found');
  const entry = await prisma.$transaction(async (tx) => {
    const updated = await tx.updateSheetEntry.update({ where: { id }, data: { ...data, editedAt: new Date() }, select });
    await tx.updateActivity.create({ data: { entryId: id, type: 'ENTRY_UPDATED', actorId: actor.id } });
    return updated;
  });
  return view(entry);
};

export const deleteEntry = async (actor: Actor, tree: OrgTree, id: string): Promise<void> => {
  await requireStationAccess(actor, tree);
  const ref = await loadRef(id);
  if (!canEditUpdateEntry(actor, tree, ref)) throw new AppError(403, FORBIDDEN);
  await prisma.updateSheetEntry.delete({ where: { id } });
};

/** Adds the TL check, or removes it when the entry is already checked. */
export const toggleTlCheck = async (actor: Actor, tree: OrgTree, id: string) => {
  await requireStationAccess(actor, tree);
  const ref = await loadRef(id);
  if (!canTlCheck(actor, tree, ref)) throw new AppError(403, FORBIDDEN);
  const checked = ref.tlCheckedById !== null;
  const entry = await prisma.$transaction(async (tx) => {
    const updated = await tx.updateSheetEntry.update({
      where: { id },
      data: checked ? { tlCheckedById: null, tlCheckedAt: null } : { tlCheckedById: actor.id, tlCheckedAt: new Date() },
      select,
    });
    await tx.updateActivity.create({
      data: { entryId: id, type: checked ? 'TL_UNCHECKED' : 'TL_CHECKED', actorId: actor.id },
    });
    return updated;
  });
  return view(entry);
};

export const markSent = async (actor: Actor, tree: OrgTree, id: string, reference: string) => {
  await requireStationAccess(actor, tree);
  await loadRef(id);
  if (!canMarkSent(actor)) throw new AppError(403, FORBIDDEN);
  const clean = stripTags(reference);
  if (!clean) throw new AppError(400, 'A reference is required');
  const entry = await prisma.$transaction(async (tx) => {
    const updated = await tx.updateSheetEntry.update({
      where: { id },
      data: { doneById: actor.id, sentAt: new Date(), reference: clean },
      select,
    });
    await tx.updateActivity.create({
      data: { entryId: id, type: 'MARKED_AS_SENT', actorId: actor.id, meta: { reference: clean } },
    });
    return updated;
  });
  return view(entry);
};

export const addSalesNote = async (actor: Actor, tree: OrgTree, id: string, note: string) => {
  await requireStationAccess(actor, tree);
  await loadRef(id);
  if (!canAddSalesNote(actor, tree)) throw new AppError(403, FORBIDDEN);
  const clean = stripTags(note);
  if (!clean) throw new AppError(400, 'The note cannot be empty');
  const entry = await prisma.$transaction(async (tx) => {
    const updated = await tx.updateSheetEntry.update({ where: { id }, data: { salesComment: clean }, select });
    await tx.updateActivity.create({
      data: { entryId: id, type: 'SALES_NOTE_ADDED', actorId: actor.id, content: clean },
    });
    return updated;
  });
  return view(entry);
};

const activitySelect = { id: true, type: true, content: true, meta: true, createdAt: true, actor: user } as const;
type ActivityRow = Prisma.UpdateActivityGetPayload<{ select: typeof activitySelect }>;
const activityView = (a: ActivityRow) => ({
  id: a.id,
  type: a.type,
  content: a.content,
  meta: a.meta,
  createdAt: a.createdAt,
  actor: toSafeUser(a.actor),
});

export const listActivities = async (actor: Actor, tree: OrgTree, id: string) => {
  await requireStationAccess(actor, tree);
  await loadRef(id);
  const rows = await prisma.updateActivity.findMany({
    where: { entryId: id },
    select: activitySelect,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  return rows.map(activityView);
};

export const addComment = async (actor: Actor, tree: OrgTree, id: string, content: string) => {
  if (!isWriter(actor)) throw new AppError(403, FORBIDDEN);
  await requireStationAccess(actor, tree);
  await loadRef(id);
  const clean = stripTags(content);
  if (!clean) throw new AppError(400, 'Comment cannot be empty');
  const row = await prisma.updateActivity.create({
    data: { entryId: id, type: 'COMMENT', content: clean, actorId: actor.id },
    select: activitySelect,
  });
  return activityView(row);
};
