import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import {
  canAddSalesNote,
  canCreateUpdateEntry,
  canEditUpdateEntry,
  canMarkSent,
  canTlCheck,
  salesProfileNames,
  leadsSalesTeam,
  isWriter,
  sideOf,
  updateScope,
} from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import { salesSideIds } from '../../lib/salesTeam';
import { homeUnits } from '../../lib/homeUnits';
import { operationSideIds } from '../../lib/operationSide';
import { safeUserSelect, toSafeUser, type SafeUserRow } from '../../lib/safeUser';
import { sanitizeRichText, stripTags } from '../../lib/sanitize';
import { buildMeta, getPagination } from '../../utils/pagination';
import { parseKey } from '../File/file.service';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { DAY_OFFSET } from './updateSheet.constant';
import { postUpdateToGroup } from './updateGroup';
import { plainText, type EntryBody, type ListEntriesQuery } from './updateSheet.validation';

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
  waitingOn: true,
  raisedBySide: true,
  cancelledAt: true,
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
  waitingOn: r.waitingOn,
  raisedBySide: r.raisedBySide,
  cancelledAt: r.cancelledAt,
});

export type EntryView = ReturnType<typeof view>;

/**
 * ADR 0026: the owning sales team (ADR 0025) and the Operation team the update is for, with its Leader,
 * Manager and Head. Super Admin, Viewer and the Sales Head see all. Always a database filter.
 * ADR 0102 §8: a plain Sales member sees only the updates of profiles they hold now.
 */
export const scope = (actor: Actor, tree: OrgTree): Prisma.UpdateSheetEntryWhereInput => {
  const s = updateScope(actor, tree);
  if (s.all) return {};
  const led = s.salesTeamIds.filter((t) => leadsSalesTeam(actor, tree, t));
  const member = s.salesTeamIds.filter((t) => !leadsSalesTeam(actor, tree, t));
  return {
    OR: [
      ...(led.length ? [{ profile: { salesTeamId: { in: led } } }] : []),
      ...(member.length ? [{ profile: { salesTeamId: { in: member }, holds: { some: { userId: actor.id, endedAt: null } } } }] : []),
      ...(s.opsTeamIds.length ? [{ teamId: { in: s.opsTeamIds } }] : []),
      ...(s.opsLineIds.length ? [{ teamId: null, serviceLineId: { in: s.opsLineIds } }] : []),
      // Matches nothing, so a person with no scope gets an empty list rather than everything.
      { id: { in: [] } },
    ],
  };
};

/** A Sales Leader may only write entries on their own sales team's profiles, a plain member on the ones they hold. */
const mayUseProfile = (actor: Actor, tree: OrgTree, profile: { salesTeamId: string | null; holds: { userId: string }[] }): boolean => {
  const limit = salesProfileNames(actor, tree);
  if (limit === null) return true;
  if (!profile.salesTeamId) return false;
  return limit.led.includes(profile.salesTeamId) || (limit.member.includes(profile.salesTeamId) && profile.holds.some((h) => h.userId === actor.id));
};

const openHolders = { where: { endedAt: null }, select: { userId: true } } as const;

/** An entry the person cannot see looks the same as one that does not exist. */
const loadRef = async (actor: Actor, tree: OrgTree, id: string) => {
  const ref = await prisma.updateSheetEntry.findFirst({
    where: { AND: [{ id }, scope(actor, tree)] },
    select: {
      id: true,
      createdById: true,
      teamId: true,
      serviceLineId: true,
      attachments: true,
      tlCheckedById: true,
      waitingOn: true,
    },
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
  const row = await prisma.updateSheetEntry.findFirst({ where: { AND: [{ id }, scope(actor, tree)] }, select });
  if (!row) throw new AppError(404, NOT_FOUND);
  return view(row);
};

export const listEntries = async (actor: Actor, tree: OrgTree, query: ListEntriesQuery) => {
  const { page, limit, skip, take } = getPagination(query);
  const where: Prisma.UpdateSheetEntryWhereInput = { AND: [buildWhere(query), scope(actor, tree)] };
  const [rows, total] = await Promise.all([
    prisma.updateSheetEntry.findMany({ where, select, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip, take }),
    prisma.updateSheetEntry.count({ where }),
  ]);
  return { data: rows.map(view), meta: buildMeta(page, limit, total) };
};

/** A new attachment must be the caller's own upload for this purpose; an unchanged one passes. */
export const checkAttachment = (actor: Actor, attachment: string | undefined | null, existing: string | null): void => {
  if (!attachment || attachment === existing) return;
  const key = parseKey(attachment);
  if (!key || key.purpose !== 'UPDATE_SHEET_ATTACHMENT' || key.uploaderId !== actor.id) {
    throw new AppError(400, 'The attachment is not a valid upload');
  }
};

/** ADR 0031: a client's name as stored and matched: no tags, trimmed, inner spaces collapsed. */
export const clientKey = (name: string): string => stripTags(name).trim().replace(/\s+/g, ' ');

/** Cleans the body. The attachment must be the caller's own upload for this purpose. */
const cleanBody = (actor: Actor, body: EntryBody, existingAttachment: string | null) => {
  const message = sanitizeRichText(body.message);
  if (!message) throw new AppError(400, 'Please write your message here');
  checkAttachment(actor, body.attachments, existingAttachment);
  return {
    clientName: clientKey(body.clientName),
    orderNumber: stripTags(body.orderNumber),
    message,
    attachments: body.attachments ?? null,
    opsComment: body.opsComment ? stripTags(body.opsComment) : null,
    salesComment: body.salesComment ? stripTags(body.salesComment) : null,
    updateTo: body.updateTo,
    profileId: body.profileId,
  };
};

type Side = 'OPERATION' | 'SALES';
type Clean = ReturnType<typeof cleanBody>;
type Units = { teamId: string | null; serviceLineId: string | null };
type ThreadRef = { id: string; waitingOn: 'OPERATION' | 'SALES' | 'DONE'; attachments: string | null };

/**
 * ADR 0031: new text for a client who already has a thread. A done thread reopens and waits on the other side.
 * An open thread waiting on the writer's side moves on (Operation answers, Sales asks for a change). An open
 * thread already waiting on the other side only takes the text. Operation's text becomes the message Sales copies.
 */
const continueThread = async (actor: Actor, tree: OrgTree, ref: ThreadRef, side: Side, data: Clean, units: Units) => {
  const other: Side = side === 'SALES' ? 'OPERATION' : 'SALES';
  const reopen = ref.waitingOn === 'DONE';
  const next = reopen || ref.waitingOn === side ? other : ref.waitingOn;
  const type = reopen ? 'REOPENED' : side === 'OPERATION' ? 'ANSWERED' : next === other ? 'NEEDS_CHANGE' : 'COMMENT';

  const changes: Prisma.UpdateSheetEntryUncheckedUpdateManyInput = {
    waitingOn: next,
    orderNumber: data.orderNumber,
    updateTo: data.updateTo,
    // A Sales request goes to the Operation team of its order; Operation keeps the thread's team.
    ...(side === 'SALES' ? units : {}),
    ...(side === 'OPERATION' ? { message: data.message, attachments: data.attachments ?? ref.attachments, editedAt: new Date() } : {}),
    ...(reopen
      ? {
          raisedBySide: side,
          createdById: actor.id,
          cancelledAt: null,
          sentAt: null,
          doneById: null,
          reference: null,
          tlCheckedById: null,
          tlCheckedAt: null,
        }
      : {}),
  };

  let activityId = '';
  const publish = await prisma.$transaction(async (tx) => {
    const { count } = await tx.updateSheetEntry.updateMany({ where: { id: ref.id, waitingOn: ref.waitingOn }, data: changes });
    if (count !== 1) throw new AppError(409, 'Someone else just moved this update. Reload it.');
    const logged = await tx.updateActivity.create({
      data: {
        entryId: ref.id,
        type,
        actorId: actor.id,
        content: plainText(data.message).slice(0, 2500),
        meta: { orderNumber: data.orderNumber },
      },
      select: { id: true },
    });
    activityId = logged.id.toString();
    // Only the side the update now waits on is told.
    if (next === 'DONE') return null;
    const notifyUnits = side === 'SALES' ? units : await tx.updateSheetEntry.findUniqueOrThrow({ where: { id: ref.id }, select: { teamId: true, serviceLineId: true } });
    const recipients = next === 'SALES' ? await salesSideIds(tx, data.profileId) : await operationSideIds(tx, tree, notifyUnits);
    const profile = await tx.profile.findUniqueOrThrow({ where: { id: data.profileId }, select: { name: true } });
    const n = await notify(
      tx,
      recipients.filter((r) => r !== actor.id),
      NOTIFICATION_TYPE.UPDATE_WAITING,
      {
        updateSheetId: ref.id,
        clientName: data.clientName,
        orderNumber: data.orderNumber,
        profileName: profile.name,
        waitingOn: next,
        move: reopen ? 'reopen' : type === 'ANSWERED' ? 'answer' : type === 'NEEDS_CHANGE' ? 'needs-change' : 'comment',
        byId: actor.id,
      },
    );
    return n.publish;
  });
  if (publish) await publish();
  // ADR 0031: Operation's text also goes into the order's project group as an ordinary message.
  if (side === 'OPERATION') {
    await postUpdateToGroup({ entryId: ref.id, orderNumber: data.orderNumber, authorId: actor.id, html: data.message, key: activityId });
  }
  const entry = await prisma.updateSheetEntry.findUniqueOrThrow({ where: { id: ref.id }, select });
  return view(entry);
};

export const createEntry = async (actor: Actor, tree: OrgTree, body: EntryBody) => {
  if (!canCreateUpdateEntry(actor, tree)) throw new AppError(403, FORBIDDEN);
  const data = cleanBody(actor, body, null);
  const profile = await prisma.profile.findUnique({
    where: { id: data.profileId },
    select: { id: true, isActive: true, salesTeamId: true, holds: openHolders },
  });
  if (!profile || !mayUseProfile(actor, tree, profile)) throw new AppError(404, 'Profile not found');
  if (!profile.isActive) throw new AppError(400, 'This profile is not active');

  // ADR 0026: Operation sends an update (waits on Sales); Sales raises a request (waits on Operation).
  const raisedBySide = sideOf(actor, tree) === 'SALES' ? 'SALES' : 'OPERATION';
  let units: { teamId: string | null; serviceLineId: string | null };
  if (raisedBySide === 'SALES') {
    // A request goes to the Operation team that delivers the order, so the order must be in the portal.
    const project = await prisma.project.findUnique({
      where: { orderNumber: data.orderNumber },
      select: { teamId: true, serviceLineId: true },
    });
    if (!project) {
      throw new AppError(400, 'This order is not in the portal yet, so there is no Operation team to ask. Check the order number.');
    }
    units = project;
  } else {
    units = homeUnits(actor, tree);
    if (!units.serviceLineId) throw new AppError(400, 'Unable to create entry because your service association is missing.');
  }
  const waitingOn = raisedBySide === 'SALES' ? 'OPERATION' : 'SALES';

  // ADR 0031: one thread per client and profile. A thread the caller can see takes the new text instead.
  const thread = await prisma.updateSheetEntry.findFirst({
    where: { AND: [scope(actor, tree), { profileId: data.profileId, clientName: { equals: data.clientName, mode: 'insensitive' } }] },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, waitingOn: true, attachments: true },
  });
  if (thread) return continueThread(actor, tree, thread, raisedBySide, data, units);

  const { entry, publish } = await prisma.$transaction(async (tx) => {
    const created = await tx.updateSheetEntry.create({
      data: { ...data, ...units, createdById: actor.id, raisedBySide, waitingOn },
      select,
    });
    await tx.updateActivity.create({ data: { entryId: created.id, type: 'ENTRY_CREATED', actorId: actor.id } });
    const payload = {
      updateSheetId: created.id,
      clientName: created.clientName,
      orderNumber: created.orderNumber,
      profileId: created.profile.id,
      profileName: created.profile.name,
      createdBy: toSafeUser(created.createdBy).name,
      waitingOn,
    };
    // Only the side the update now waits on is told.
    const n =
      waitingOn === 'SALES'
        ? await notify(tx, await salesSideIds(tx, data.profileId), NOTIFICATION_TYPE.UPDATE_SHEET_CREATED, payload)
        : await notify(
            tx,
            (await operationSideIds(tx, tree, units)).filter((id) => id !== actor.id),
            NOTIFICATION_TYPE.UPDATE_WAITING,
            payload,
          );
    return { entry: created, publish: n.publish };
  });
  await publish();
  // ADR 0031: Operation's update also goes into the order's project group as an ordinary message.
  if (raisedBySide === 'OPERATION') {
    await postUpdateToGroup({ entryId: entry.id, orderNumber: entry.orderNumber, authorId: actor.id, html: data.message, key: 'new' });
  }
  return view(entry);
};

export const updateEntry = async (actor: Actor, tree: OrgTree, id: string, body: EntryBody) => {
  const ref = await loadRef(actor, tree, id);
  if (!canEditUpdateEntry(actor, tree, ref)) throw new AppError(403, FORBIDDEN);
  const data = cleanBody(actor, body, ref.attachments);
  const profile = await prisma.profile.findUnique({ where: { id: data.profileId }, select: { id: true, salesTeamId: true, holds: openHolders } });
  if (!profile || !mayUseProfile(actor, tree, profile)) throw new AppError(404, 'Profile not found');
  const entry = await prisma.$transaction(async (tx) => {
    const updated = await tx.updateSheetEntry.update({ where: { id }, data: { ...data, editedAt: new Date() }, select });
    await tx.updateActivity.create({ data: { entryId: id, type: 'ENTRY_UPDATED', actorId: actor.id } });
    return updated;
  });
  return view(entry);
};

export const deleteEntry = async (actor: Actor, tree: OrgTree, id: string): Promise<void> => {
  const ref = await loadRef(actor, tree, id);
  if (!canEditUpdateEntry(actor, tree, ref)) throw new AppError(403, FORBIDDEN);
  await prisma.updateSheetEntry.delete({ where: { id } });
};

/** Adds the TL check, or removes it when the entry is already checked. */
export const toggleTlCheck = async (actor: Actor, tree: OrgTree, id: string) => {
  const ref = await loadRef(actor, tree, id);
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

/** The old Update Sheet "mark sent" (done grant, reference required). New screens use POST /updates/:id/sent. */
export const markSent = async (actor: Actor, tree: OrgTree, id: string, reference: string) => {
  const ref = await loadRef(actor, tree, id);
  if (!canMarkSent(actor)) throw new AppError(403, FORBIDDEN);
  if (ref.waitingOn === 'OPERATION') throw new AppError(409, 'This update is waiting on Operation');
  const clean = stripTags(reference);
  if (!clean) throw new AppError(400, 'A reference is required');
  const entry = await prisma.$transaction(async (tx) => {
    const updated = await tx.updateSheetEntry.update({
      where: { id },
      data: { doneById: actor.id, sentAt: new Date(), reference: clean, waitingOn: 'DONE' },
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
  await loadRef(actor, tree, id);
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
  await loadRef(actor, tree, id);
  const rows = await prisma.updateActivity.findMany({
    where: { entryId: id },
    select: activitySelect,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  return rows.map(activityView);
};

export const addComment = async (actor: Actor, tree: OrgTree, id: string, content: string) => {
  if (!isWriter(actor)) throw new AppError(403, FORBIDDEN);
  await loadRef(actor, tree, id);
  const clean = stripTags(content);
  if (!clean) throw new AppError(400, 'Comment cannot be empty');
  const row = await prisma.updateActivity.create({
    data: { entryId: id, type: 'COMMENT', content: clean, actorId: actor.id },
    select: activitySelect,
  });
  return activityView(row);
};
