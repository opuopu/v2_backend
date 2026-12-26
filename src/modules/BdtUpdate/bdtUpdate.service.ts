import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { getOrgTree } from '../../authz/orgTree';
import { isBdtMember, isLive, isSalesTeam, isSuperAdmin, isWriter } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { stripTags } from '../../lib/sanitize';
import { deleteObject } from '../../lib/storage';
import { parseKey, registerDownloadCheck } from '../File/file.service';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import type { AllQuery, BdtFile, MarkSentBody, SendBody } from './bdtUpdate.validation';

// ADR 0123: BDT sends a one-way update (or delivery) about a profile's order. It goes to whoever holds the profile at
// send time, or to the Head of the profile's Sales team when nobody holds it. The holder copies it to the client and
// marks it Sent with a proof file. The old BDT order threads (ADR 0104) are read-only from now on.

export const BDT_ONLY = 'Only BDT and the Super Admin can send updates';
export const LIST_ONLY = 'Only BDT and the Super Admin see the updates list';
export const OWN_ONLY = 'Only the person who added this update can delete it.';
export const LOCKED = 'This update is already sent to the client, so it stays.';
export const NO_RECIPIENT = 'This profile has no holder or team leader yet.';
export const PICK_PROFILE = 'Pick a profile from the list';
export const ALREADY_SENT = 'This update is already marked sent.';
export const NOT_AN_UPLOAD = 'The file is not a valid upload';
export const NOT_FOUND = 'Update not found';
const FORBIDDEN = 'You are not allowed to do this';

const PROFILE_MIN = 2;
const PROFILE_HITS = 10;

type Person = { id: string; name: string };
type Recipient = Person & { via: 'HOLDER' | 'TEAM_HEAD' };
const active = { accountStatus: 'ACTIVE', deletedAt: null } satisfies Prisma.UserWhereInput;

/** ADR 0124: BDT members and the Super Admin send updates, for any profile. */
const requireBdtSender = (actor: Actor, tree: OrgTree): void => {
  if (!isWriter(actor) || !(isSuperAdmin(actor) || isBdtMember(actor, tree))) throw new AppError(403, BDT_ONLY);
};

/** ADR 0124: the Super Admin and every BDT member see every update. */
export const seesAllUpdates = (actor: Actor, tree: OrgTree): boolean => isSuperAdmin(actor) || (isLive(actor) && isBdtMember(actor, tree));

/** Who holds the profile now (an open hold of an active person), or null. */
const holderOf = async (db: Prisma.TransactionClient | typeof prisma, profileId: string): Promise<Person | null> => {
  const h = await db.profileHold.findFirst({
    where: { profileId, endedAt: null, user: active },
    orderBy: { startedAt: 'desc' },
    select: { user: { select: { id: true, fullName: true } } },
  });
  return h ? { id: h.user.id, name: h.user.fullName } : null;
};

/** The first Head (team Lead) of the Sales team, or null. */
const teamHeadOf = async (db: Prisma.TransactionClient | typeof prisma, teamId: string | null): Promise<Person | null> => {
  if (!teamId) return null;
  const m = await db.membership.findFirst({
    where: { unitId: teamId, position: 'HEAD', user: active },
    orderBy: { createdAt: 'asc' },
    select: { user: { select: { id: true, fullName: true } } },
  });
  return m ? { id: m.user.id, name: m.user.fullName } : null;
};

/** The holder now, else the team's Head, else null. */
export const recipientOf = async (db: Prisma.TransactionClient | typeof prisma, profile: { id: string; salesTeamId: string | null }): Promise<Recipient | null> => {
  const holder = await holderOf(db, profile.id);
  if (holder) return { ...holder, via: 'HOLDER' };
  const head = await teamHeadOf(db, profile.salesTeamId);
  return head ? { ...head, via: 'TEAM_HEAD' } : null;
};

/**
 * Who sees an update on the holder side: its recipient, whoever holds its profile now, and the Head or Deputy of the
 * profile's Sales team. The Super Admin sees every one.
 */
export const inboxWhere = async (actor: Actor, tree: OrgTree): Promise<Prisma.BdtUpdateWhereInput> => {
  if (isSuperAdmin(actor)) return {};
  const leadTeams = actor.memberships.filter((m) => (m.position === 'HEAD' || m.position === 'DEPUTY') && isSalesTeam(tree, m.unitId)).map((m) => m.unitId);
  const held = (await prisma.profileHold.findMany({ where: { userId: actor.id, endedAt: null }, select: { profileId: true } })).map((h) => h.profileId);
  const or: Prisma.BdtUpdateWhereInput[] = [{ recipientId: actor.id }];
  if (held.length) or.push({ profileId: { in: held } });
  if (leadTeams.length) or.push({ profile: { salesTeamId: { in: leadTeams } } });
  return { OR: or };
};

/** OPEN updates this person can mark sent: the Messages badge. */
export const toSendCount = async (actor: Actor, tree: OrgTree): Promise<number> => prisma.bdtUpdate.count({ where: { AND: [{ status: 'OPEN' }, await inboxWhere(actor, tree)] } });

const rowSelect = {
  id: true,
  kind: true,
  status: true,
  clientName: true,
  orderRef: true,
  amountCents: true,
  message: true,
  fileKey: true,
  fileName: true,
  fileContentType: true,
  fileSize: true,
  proofKey: true,
  proofName: true,
  proofContentType: true,
  proofSize: true,
  proofNote: true,
  createdAt: true,
  sentAt: true,
  profile: { select: { id: true, name: true, salesTeam: { select: { name: true } } } },
  createdBy: { select: { id: true, fullName: true } },
  recipient: { select: { id: true, fullName: true } },
  sentBy: { select: { id: true, fullName: true } },
} as const satisfies Prisma.BdtUpdateSelect;
type Row = Prisma.BdtUpdateGetPayload<{ select: typeof rowSelect }>;

const fileOut = (key: string | null, name: string | null, contentType: string | null, size: number | null) => (key ? { key, name: name ?? 'file', contentType: contentType ?? '', size: size ?? 0 } : null);

export const rowOut = (r: Row) => ({
  id: r.id,
  kind: r.kind,
  status: r.status,
  profile: { id: r.profile.id, name: r.profile.name },
  team: r.profile.salesTeam?.name ?? null,
  clientName: r.clientName,
  orderRef: r.orderRef,
  amount: r.amountCents === null ? null : Number(r.amountCents) / 100,
  message: r.message,
  file: fileOut(r.fileKey, r.fileName, r.fileContentType, r.fileSize),
  from: { id: r.createdBy.id, name: r.createdBy.fullName },
  to: { id: r.recipient.id, name: r.recipient.fullName },
  createdAt: r.createdAt,
  sentAt: r.sentAt,
  sentBy: r.sentBy ? { id: r.sentBy.id, name: r.sentBy.fullName } : null,
  proof: fileOut(r.proofKey, r.proofName, r.proofContentType, r.proofSize),
  proofNote: r.proofNote,
});

/** The file must be the caller's own BDT_UPDATE_FILE upload. */
const checkFile = (actorId: string, f: BdtFile): void => {
  const key = parseKey(f.key);
  if (!key || key.purpose !== 'BDT_UPDATE_FILE' || key.uploaderId !== actorId) throw new AppError(400, NOT_AN_UPLOAD);
};

const kindWords = (kind: 'UPDATE' | 'DELIVERY') => (kind === 'DELIVERY' ? 'a delivery' : 'an update');

/** POST /bdt-updates */
export const sendUpdate = async (actor: Actor, tree: OrgTree, body: SendBody) => {
  requireBdtSender(actor, tree);
  if (body.file) checkFile(actor.id, body.file);
  const profile = await prisma.profile.findFirst({ where: { id: body.profileId, isActive: true }, select: { id: true, name: true, salesTeamId: true } });
  if (!profile) throw new AppError(400, PICK_PROFILE);
  const me = await prisma.user.findUniqueOrThrow({ where: { id: actor.id }, select: { fullName: true } });

  const out = await prisma.$transaction(async (tx) => {
    const to = await recipientOf(tx, profile);
    if (!to) throw new AppError(409, NO_RECIPIENT);
    const clientName = stripTags(body.clientName).trim();
    const created = await tx.bdtUpdate.create({
      data: {
        kind: body.kind,
        profileId: profile.id,
        clientName,
        orderRef: stripTags(body.orderRef).trim(),
        amountCents: body.amount === null || body.amount === undefined ? null : BigInt(Math.round(body.amount * 100)),
        message: stripTags(body.message).trim(),
        fileKey: body.file?.key ?? null,
        fileName: body.file ? stripTags(body.file.name) : null,
        fileContentType: body.file?.contentType ?? null,
        fileSize: body.file?.size ?? null,
        createdById: actor.id,
        recipientId: to.id,
      },
      select: rowSelect,
    });
    await writeAudit(tx, { entity: 'BDT_UPDATE', entityId: created.id, action: 'CREATE', actorId: actor.id, meta: { kind: body.kind, profileId: profile.id, recipientId: to.id, via: to.via } });
    const text = `${me.fullName} (BDT) sent ${kindWords(body.kind)} for ${clientName} on ${profile.name}`;
    const url = `/messages?bdt=1&update=${created.id}`;
    const notice = await notify(
      tx,
      [to.id],
      NOTIFICATION_TYPE.BDT_UPDATE_NEW,
      { bdtUpdateId: created.id, profileId: profile.id, profileName: profile.name, byId: actor.id, byName: me.fullName, text, href: url },
      { push: { userIds: [to.id], notice: { title: body.kind === 'DELIVERY' ? 'BDT delivery to send' : 'BDT update to send', body: text, tag: `bdt-update-${created.id}`, url, type: NOTIFICATION_TYPE.BDT_UPDATE_NEW } } },
    );
    return { row: created, via: to.via, publish: notice.publish };
  });
  await out.publish();
  return { ...rowOut(out.row), via: out.via };
};

const paged = (page: number, limit: number, total: number) => ({ page, limit, total, totalPage: Math.max(1, Math.ceil(total / limit)) });

/** GET /bdt-updates/mine: the sender's own, newest first. */
export const myUpdates = async (actor: Actor, page: number, limit: number) => {
  const where: Prisma.BdtUpdateWhereInput = { createdById: actor.id };
  const [rows, total] = await Promise.all([
    prisma.bdtUpdate.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * limit, take: limit, select: rowSelect }),
    prisma.bdtUpdate.count({ where }),
  ]);
  return { rows: rows.map(rowOut), meta: paged(page, limit, total) };
};

/** GET /bdt-updates/inbox?status: To send (oldest first, so nothing waits too long) or Sent (newest first). */
export const inbox = async (actor: Actor, tree: OrgTree, status: 'OPEN' | 'SENT', page: number, limit: number) => {
  const seen = await inboxWhere(actor, tree);
  const where: Prisma.BdtUpdateWhereInput = { AND: [{ status }, seen] };
  const orderBy: Prisma.BdtUpdateOrderByWithRelationInput[] = status === 'OPEN' ? [{ createdAt: 'asc' }, { id: 'asc' }] : [{ sentAt: 'desc' }, { id: 'desc' }];
  const [rows, total, open, sent] = await Promise.all([
    prisma.bdtUpdate.findMany({ where, orderBy, skip: (page - 1) * limit, take: limit, select: rowSelect }),
    prisma.bdtUpdate.count({ where }),
    prisma.bdtUpdate.count({ where: { AND: [{ status: 'OPEN' }, seen] } }),
    prisma.bdtUpdate.count({ where: { AND: [{ status: 'SENT' }, seen] } }),
  ]);
  return { rows: rows.map(rowOut), meta: { ...paged(page, limit, total), counts: { open, sent } } };
};

/** True when the person sees the update on the holder side. */
const handles = async (actor: Actor, tree: OrgTree, id: string): Promise<boolean> => (await prisma.bdtUpdate.count({ where: { AND: [{ id }, await inboxWhere(actor, tree)] } })) > 0;

/** POST /bdt-updates/:id/sent: the holder side copied it to the client; the proof file is required. */
export const markSent = async (actor: Actor, tree: OrgTree, id: string, body: MarkSentBody) => {
  const exists = await prisma.bdtUpdate.findUnique({ where: { id }, select: { id: true } });
  if (!exists) throw new AppError(404, NOT_FOUND);
  if (!isWriter(actor) || !(await handles(actor, tree, id))) throw new AppError(403, FORBIDDEN);
  checkFile(actor.id, body.proof);
  const me = await prisma.user.findUniqueOrThrow({ where: { id: actor.id }, select: { fullName: true } });
  const now = new Date();

  const out = await prisma.$transaction(async (tx) => {
    const changed = await tx.bdtUpdate.updateMany({
      where: { id, status: 'OPEN' },
      data: {
        status: 'SENT',
        sentAt: now,
        sentById: actor.id,
        proofKey: body.proof.key,
        proofName: stripTags(body.proof.name),
        proofContentType: body.proof.contentType,
        proofSize: body.proof.size,
        proofNote: body.note ? stripTags(body.note).trim() || null : null,
      },
    });
    if (changed.count === 0) throw new AppError(409, ALREADY_SENT);
    const row = await tx.bdtUpdate.findUniqueOrThrow({ where: { id }, select: rowSelect });
    await writeAudit(tx, { entity: 'BDT_UPDATE', entityId: id, action: 'STATUS_CHANGE', actorId: actor.id, changes: { status: ['OPEN', 'SENT'] }, meta: { proofKey: body.proof.key } });
    const text = `${me.fullName} sent your ${row.kind === 'DELIVERY' ? 'delivery' : 'update'} for ${row.clientName} (${row.profile.name}) to the client`;
    const notice =
      row.createdBy.id === actor.id
        ? { publish: async () => undefined }
        : await notify(
            tx,
            [row.createdBy.id],
            NOTIFICATION_TYPE.BDT_UPDATE_SENT,
            { bdtUpdateId: id, profileId: row.profile.id, profileName: row.profile.name, byId: actor.id, byName: me.fullName, text, href: '/bdt' },
            { push: { userIds: [row.createdBy.id], notice: { title: 'Update sent to the client', body: text, tag: `bdt-update-${id}`, url: '/bdt', type: NOTIFICATION_TYPE.BDT_UPDATE_SENT } } },
          );
    return { row, publish: notice.publish };
  });
  await out.publish();
  return rowOut(out.row);
};

/** GET /bdt-updates/profiles?q: active profiles for the suggestion box, with who holds each and where it would go. */
export const suggestProfiles = async (actor: Actor, tree: OrgTree, q: string) => {
  requireBdtSender(actor, tree);
  const term = q.trim();
  if (term.length < PROFILE_MIN) return [];
  const hits = await prisma.profile.findMany({
    where: { isActive: true, name: { contains: term, mode: 'insensitive' } },
    orderBy: { name: 'asc' },
    take: 50,
    select: { id: true, name: true, salesTeamId: true, salesTeam: { select: { name: true } } },
  });
  const low = term.toLowerCase();
  const first = (name: string) => (name.toLowerCase().startsWith(low) ? 0 : 1);
  const top = hits.sort((a, b) => first(a.name) - first(b.name) || a.name.localeCompare(b.name)).slice(0, PROFILE_HITS);
  return Promise.all(
    top.map(async (p) => {
      const holder = await holderOf(prisma, p.id);
      const goesTo = holder ? { ...holder, via: 'HOLDER' as const } : await teamHeadOf(prisma, p.salesTeamId).then((h) => (h ? { ...h, via: 'TEAM_HEAD' as const } : null));
      return { id: p.id, name: p.name, team: p.salesTeam?.name ?? null, holder, goesTo };
    }),
  );
};

// ADR 0123: an update's file and its proof open for the sender and everyone on the holder side; before the file is
// saved on an update, only for the uploader.
registerDownloadCheck('BDT_UPDATE_FILE', async (actor, file) => {
  const row = await prisma.bdtUpdate.findFirst({ where: { OR: [{ fileKey: file.key }, { proofKey: file.key }] }, select: { id: true, createdById: true } });
  if (!row) return actor.id === file.uploaderId;
  if (row.createdById === actor.id) return true;
  const tree = await getOrgTree();
  // ADR 0124: every BDT member and the Super Admin see every update, so its files too.
  return seesAllUpdates(actor, tree) || handles(actor, tree, row.id);
});

// ADR 0124: the one Updates list, delete while WIP, and the 30-day removal after Sent or Delivered.

const DAY_MS = 86_400_000;
const dhakaStart = (d: string) => new Date(`${d}T00:00:00+06:00`);

/** WIP is OPEN; Sent is a SENT update; Delivered is a SENT delivery. */
const statusWhere = (status: AllQuery['status']): Prisma.BdtUpdateWhereInput => {
  if (status === 'WIP') return { status: 'OPEN' };
  if (status === 'SENT') return { status: 'SENT', kind: 'UPDATE' };
  if (status === 'DELIVERED') return { status: 'SENT', kind: 'DELIVERY' };
  return {};
};

/** GET /bdt-updates: every update, for the Super Admin and BDT, newest first, with the filters. */
export const listAll = async (actor: Actor, tree: OrgTree, f: AllQuery) => {
  if (!seesAllUpdates(actor, tree)) throw new AppError(403, LIST_ONLY);
  const and: Prisma.BdtUpdateWhereInput[] = [statusWhere(f.status)];
  if (f.kind) and.push({ kind: f.kind });
  if (f.profileId) and.push({ profileId: f.profileId });
  if (f.from) and.push({ createdAt: { gte: dhakaStart(f.from) } });
  if (f.to) and.push({ createdAt: { lt: new Date(dhakaStart(f.to).getTime() + DAY_MS) } });
  const q = f.q.trim();
  if (q) {
    const has = { contains: q, mode: 'insensitive' } as const;
    and.push({ OR: [{ clientName: has }, { orderRef: has }, { message: has }] });
  }
  const where: Prisma.BdtUpdateWhereInput = { AND: and };
  const [rows, total] = await Promise.all([
    prisma.bdtUpdate.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (f.page - 1) * f.limit, take: f.limit, select: rowSelect }),
    prisma.bdtUpdate.count({ where }),
  ]);
  return { rows: rows.map((r) => ({ ...rowOut(r), canDelete: r.status === 'OPEN' && r.createdBy.id === actor.id })), meta: paged(f.page, f.limit, total) };
};

/** GET /bdt-updates/profile-options: the profiles that have updates, for the list's profile filter. */
export const profileOptions = async (actor: Actor, tree: OrgTree) => {
  if (!seesAllUpdates(actor, tree)) throw new AppError(403, LIST_ONLY);
  return prisma.profile.findMany({ where: { bdtUpdates: { some: {} } }, orderBy: { name: 'asc' }, select: { id: true, name: true } });
};

/** Every notification about the update: their text names the client, so they go with it. */
const dropNotices = (tx: Prisma.TransactionClient, id: string) => tx.notification.deleteMany({ where: { payload: { path: ['bdtUpdateId'], equals: id } } });

const removeFiles = async (keys: (string | null)[], remove: (key: string) => Promise<void>) => {
  for (const key of keys) if (key) await remove(key);
};

/** DELETE /bdt-updates/:id: only the person who added it, and only while it is WIP. The row, its notices and its file go. */
export const deleteUpdate = async (actor: Actor, id: string, remove: (key: string) => Promise<void> = deleteObject) => {
  const row = await prisma.bdtUpdate.findUnique({ where: { id }, select: { id: true, status: true, createdById: true, fileKey: true } });
  if (!row) throw new AppError(404, NOT_FOUND);
  if (!isWriter(actor) || row.createdById !== actor.id) throw new AppError(403, OWN_ONLY);
  if (row.status !== 'OPEN') throw new AppError(409, LOCKED);
  await prisma.$transaction(async (tx) => {
    const gone = await tx.bdtUpdate.deleteMany({ where: { id, status: 'OPEN', createdById: actor.id } });
    if (gone.count === 0) throw new AppError(409, LOCKED);
    await dropNotices(tx, id);
    // No message, client or order text: only who did what to which id.
    await writeAudit(tx, { entity: 'BDT_UPDATE', entityId: id, action: 'DELETE', actorId: actor.id });
  });
  try {
    await removeFiles([row.fileKey], remove);
  } catch (err) {
    console.error('Removing a deleted BDT update file failed', id, (err as Error).message);
  }
  return { id };
};

const PURGE_PER_RUN = 500;

/** Sent or Delivered updates past BDT_RETENTION_DAYS (30) since they were marked done. WIP is never picked. */
export const bdtUpdatesDue = async (now: Date, days: number, only?: string[]) =>
  prisma.bdtUpdate.findMany({
    where: { status: 'SENT', sentAt: { lt: new Date(now.getTime() - days * DAY_MS) }, ...(only ? { id: { in: only } } : {}) },
    orderBy: { sentAt: 'asc' },
    take: PURGE_PER_RUN,
    select: { id: true, fileKey: true, proofKey: true },
  });

/**
 * Deletes each one completely: its file and proof first (a failure leaves the row to try again the next night), then
 * the row and its notifications. The audit line keeps only the id.
 */
export const removeOldBdtUpdates = async (now: Date, days: number, opts: { only?: string[]; remove?: (key: string) => Promise<void> } = {}) => {
  const remove = opts.remove ?? deleteObject;
  let removed = 0;
  let failed = 0;
  for (const r of await bdtUpdatesDue(now, days, opts.only)) {
    try {
      await removeFiles([r.fileKey, r.proofKey], remove);
      await prisma.$transaction(async (tx) => {
        const gone = await tx.bdtUpdate.deleteMany({ where: { id: r.id, status: 'SENT' } });
        if (gone.count === 0) return;
        await dropNotices(tx, r.id);
        await writeAudit(tx, { entity: 'BDT_UPDATE', entityId: r.id, action: 'PURGE', actorId: null });
      });
      removed++;
    } catch (err) {
      failed++;
      console.error('Removing an old BDT update failed', r.id, (err as Error).message);
    }
  }
  return { removed, failed };
};
