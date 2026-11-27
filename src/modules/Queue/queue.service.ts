import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import {
  canChangeQueue,
  canGiveQueueLinks,
  canOpenQueue,
  canRequestQueue,
  isAtOrBelow,
  isSalesMember,
  seesAllQueues,
} from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { homeUnits } from '../../lib/homeUnits';
import { prisma } from '../../lib/prisma';
import { safeUserSelect, toSafeUser, type SafeUserRow } from '../../lib/safeUser';
import { stripTags } from '../../lib/sanitize';
import { buildMeta, getPagination } from '../../utils/pagination';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { DUPLICATE_WINDOW_MS, KEY_ATTEMPTS, KEY_PREFIX } from './queue.constant';
import type { ListQueuesQuery, QueueBody } from './queue.validation';

const FORBIDDEN = 'You are not allowed to do this';
const NOT_FOUND = 'Queue not found.';
const user = { select: safeUserSelect } as const;

const select = {
  id: true,
  queueKey: true,
  clientName: true,
  orderNumber: true,
  message: true,
  status: true,
  profile: { select: { id: true, name: true } },
  serviceLine: { select: { id: true, name: true } },
  requestedBy: user,
  assignedTo: user,
  links: { select: { id: true, title: true, url: true, createdAt: true }, orderBy: { createdAt: 'asc' } },
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.QueueSelect;

type Row = Prisma.QueueGetPayload<{ select: typeof select }>;
const person = (row: SafeUserRow | null) => (row ? toSafeUser(row) : null);

const view = (r: Row) => ({
  id: r.id,
  queueKey: r.queueKey,
  clientName: r.clientName,
  orderNumber: r.orderNumber,
  message: r.message,
  status: r.status,
  profile: r.profile,
  serviceLine: r.serviceLine,
  requestedBy: person(r.requestedBy),
  assignedTo: person(r.assignedTo),
  links: r.links,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

const requireOpen = (actor: Actor, tree: OrgTree): void => {
  if (!canOpenQueue(actor, tree)) throw new AppError(403, FORBIDDEN);
};

/** The one profile a typed name matches. Names are unique, so more than one means bad data. */
const findProfile = async (name: string) => {
  const found = await prisma.profile.findMany({
    where: { name: { equals: name, mode: 'insensitive' } },
    select: { id: true, isActive: true },
    take: 2,
  });
  if (found.length === 0) {
    throw new AppError(400, 'No profile matches this name. Check the spelling or ask your team for the correct name.');
  }
  if (found.length > 1) {
    throw new AppError(400, 'This name matches more than one profile. Please ask an administrator to resolve the duplicate names.');
  }
  if (!found[0].isActive) throw new AppError(400, 'This profile is not active.');
  return found[0].id;
};

export const validateProfile = async (actor: Actor, tree: OrgTree, value: string) => {
  requireOpen(actor, tree);
  const name = stripTags(value);
  if (!name) throw new AppError(400, 'Please enter a profile name.');
  if (name.length > 200 || /[\r\n]/.test(value)) {
    throw new AppError(400, 'Please enter one profile name, up to 200 characters.');
  }
  return { profileId: await findProfile(name) };
};

/** A line the caller named must exist; otherwise Operation people use the line they sit in. */
const resolveServiceLine = (actor: Actor, tree: OrgTree, asked?: string): string | null => {
  if (asked) {
    if (tree.get(asked)?.type !== 'SERVICE_LINE') throw new AppError(400, 'Unknown service line.');
    return asked;
  }
  return homeUnits(actor, tree).serviceLineId;
};

const generateKey = async (tx: Prisma.TransactionClient): Promise<string> => {
  for (let i = 0; i < KEY_ATTEMPTS; i += 1) {
    const key = `${KEY_PREFIX}-${Math.floor(100000 + Math.random() * 900000)}`;
    if (!(await tx.queue.findUnique({ where: { queueKey: key }, select: { id: true } }))) return key;
  }
  throw new AppError(503, 'Could not create a queue number. Please try again.');
};

const isUniqueViolation = (err: unknown): boolean => (err as { code?: string } | null)?.code === 'P2002';

const waitText = (createdAt: Date, now: number): { ago: number; left: string } => {
  const ago = Math.floor((now - createdAt.getTime()) / 60_000);
  const minutes = Math.max(Math.ceil(DUPLICATE_WINDOW_MS / 60_000) - ago, 0);
  const h = Math.floor(minutes / 60);
  return { ago, left: h > 0 ? `${h}h ${minutes % 60}m` : `${minutes} minute(s)` };
};

export const createQueue = async (actor: Actor, tree: OrgTree, body: QueueBody, now: number = Date.now()) => {
  if (!canRequestQueue(actor, tree)) throw new AppError(403, FORBIDDEN);
  const profileId = await findProfile(stripTags(body.profileName));
  const clientName = stripTags(body.clientName);
  const message = stripTags(body.message);
  if (!clientName || !message) throw new AppError(400, 'Client name and message are required.');
  const serviceLineId = resolveServiceLine(actor, tree, body.serviceLineId);
  const operation = !isSalesMember(actor, tree) && actor.systemRole === 'USER';

  // The same client and service line cannot be requested twice within 5 hours. For Operation the
  // lock covers the whole service line; for everyone else it is per person. A GIVEN queue counts.
  const existing = await prisma.queue.findFirst({
    where: {
      ...(operation ? {} : { requestedById: actor.id }),
      clientName: { equals: clientName, mode: 'insensitive' },
      serviceLineId,
      createdAt: { gte: new Date(now - DUPLICATE_WINDOW_MS) },
    },
    select: { createdAt: true, requestedBy: { select: { fullName: true } } },
  });
  if (existing) {
    const { ago, left } = waitText(existing.createdAt, now);
    throw new AppError(
      409,
      operation
        ? `A queue for "${clientName}" under this service was already requested by ${existing.requestedBy.fullName} ${ago} min ago. Please wait ${left} before requesting it again.`
        : `A queue for "${clientName}" already exists (submitted ${ago} min ago). Please wait ${left} before submitting again.`,
    );
  }

  for (let attempt = 1; ; attempt += 1) {
    try {
      const { queue, publish } = await prisma.$transaction(async (tx) => {
        const created = await tx.queue.create({
          data: {
            queueKey: await generateKey(tx),
            profileId,
            clientName,
            orderNumber: body.orderNumber ? stripTags(body.orderNumber) || null : null,
            message,
            requestedById: actor.id,
            serviceLineId,
          },
          select,
        });
        // The sales people whose station today covers this profile.
        const sellers = await tx.stationAssignmentProfile.findMany({
          where: { profileId, assignment: { user: { accountStatus: 'ACTIVE', deletedAt: null } } },
          select: { assignment: { select: { userId: true } } },
        });
        const n = await notify(
          tx,
          sellers.map((s) => s.assignment.userId),
          NOTIFICATION_TYPE.QUEUE_REQUESTED,
          {
            queueId: created.id,
            queueKey: created.queueKey,
            clientName: created.clientName,
            profileId: created.profile.id,
            profileName: created.profile.name,
            requestedBy: toSafeUser(created.requestedBy).name,
            message: created.message,
          },
        );
        return { queue: created, publish: n.publish };
      });
      await publish();
      return view(queue);
    } catch (err) {
      // Two requests picked the same number at once: try again with a new one.
      if (isUniqueViolation(err) && attempt < KEY_ATTEMPTS) continue;
      if (isUniqueViolation(err)) throw new AppError(409, 'Could not create a unique queue number. Please try again.');
      throw err;
    }
  }
};

export const updateQueue = async (actor: Actor, tree: OrgTree, id: string, body: QueueBody) => {
  const current = await prisma.queue.findUnique({ where: { id }, select: { requestedById: true, status: true } });
  if (!current) throw new AppError(404, NOT_FOUND);
  if (!canChangeQueue(actor, current)) throw new AppError(403, 'You are not allowed to edit this queue.');
  if (current.status !== 'REQUESTED') throw new AppError(400, "Only queues with status 'Requested' can be edited.");
  const profileId = await findProfile(stripTags(body.profileName));
  const clientName = stripTags(body.clientName);
  const message = stripTags(body.message);
  if (!clientName || !message) throw new AppError(400, 'Client name and message are required.');
  const row = await prisma.queue.update({
    where: { id },
    data: {
      profileId,
      clientName,
      orderNumber: body.orderNumber ? stripTags(body.orderNumber) || null : null,
      message,
      serviceLineId: resolveServiceLine(actor, tree, body.serviceLineId),
    },
    select,
  });
  return view(row);
};

export const deleteQueue = async (actor: Actor, id: string): Promise<void> => {
  const current = await prisma.queue.findUnique({ where: { id }, select: { requestedById: true } });
  if (!current) throw new AppError(404, NOT_FOUND);
  if (!canChangeQueue(actor, current)) throw new AppError(403, 'You are not allowed to delete this queue.');
  await prisma.queue.delete({ where: { id } }); // the links go with it
};

/** Replaces the links, marks the queue GIVEN and tells the person who asked. */
export const submitLinks = async (
  actor: Actor,
  tree: OrgTree,
  id: string,
  links: { title: string; url: string }[],
) => {
  if (!canGiveQueueLinks(actor, tree)) throw new AppError(403, 'Only sales members can submit links.');
  const found = await prisma.queue.findUnique({ where: { id }, select: { id: true } });
  if (!found) throw new AppError(404, NOT_FOUND);
  const { queue, publish } = await prisma.$transaction(async (tx) => {
    await tx.queueLink.deleteMany({ where: { queueId: id } });
    await tx.queueLink.createMany({
      data: links.map((l) => ({ queueId: id, title: stripTags(l.title), url: l.url })),
    });
    const updated = await tx.queue.update({
      where: { id },
      data: { status: 'GIVEN', assignedToId: actor.id },
      select,
    });
    const n = await notify(tx, [updated.requestedBy.id], NOTIFICATION_TYPE.QUEUE_GIVEN, {
      queueId: updated.id,
      queueKey: updated.queueKey,
      clientName: updated.clientName,
      profileId: updated.profile.id,
      profileName: updated.profile.name,
      givenBy: toSafeUser(updated.assignedTo!).name,
    });
    return { queue: updated, publish: n.publish };
  });
  await publish();
  return view(queue);
};

/** Super Admin, Viewer and Sales see all. Others see their own and those of people below them. */
const scope = (actor: Actor, tree: OrgTree): Prisma.QueueWhereInput => {
  if (seesAllQueues(actor, tree)) return {};
  const led = actor.memberships.filter((m) => m.position !== 'MEMBER').map((m) => m.unitId);
  const below = [...tree.keys()].filter((unitId) => led.some((l) => isAtOrBelow(tree, unitId, l)));
  return {
    OR: [
      { requestedById: actor.id },
      ...(below.length > 0 ? [{ requestedBy: { memberships: { some: { unitId: { in: below } } } } }] : []),
    ],
  };
};

export const listQueues = async (actor: Actor, tree: OrgTree, query: ListQueuesQuery) => {
  requireOpen(actor, tree);
  const { page, limit, skip, take } = getPagination(query);
  const base: Prisma.QueueWhereInput[] = [scope(actor, tree)];
  if (query.profileIds.length > 0) base.push({ profileId: { in: query.profileIds } });
  if (query.searchQuery) {
    base.push({
      OR: [
        { clientName: { equals: query.searchQuery, mode: 'insensitive' } },
        { orderNumber: { contains: query.searchQuery, mode: 'insensitive' } },
        { queueKey: { contains: query.searchQuery, mode: 'insensitive' } },
      ],
    });
  }
  const baseWhere: Prisma.QueueWhereInput = { AND: base };
  const where: Prisma.QueueWhereInput = query.status ? { AND: [baseWhere, { status: query.status }] } : baseWhere;
  const [rows, total, requested, given] = await Promise.all([
    prisma.queue.findMany({
      where,
      select,
      // Waiting requests oldest first, so the longest wait is on top. Everything else newest first.
      orderBy: [{ createdAt: query.status === 'REQUESTED' ? 'asc' : 'desc' }, { id: 'asc' }],
      skip,
      take,
    }),
    prisma.queue.count({ where }),
    prisma.queue.count({ where: { AND: [baseWhere, { status: 'REQUESTED' }] } }),
    prisma.queue.count({ where: { AND: [baseWhere, { status: 'GIVEN' }] } }),
  ]);
  return {
    data: rows.map(view),
    meta: { ...buildMeta(page, limit, total), counts: { all: requested + given, requested, given } },
  };
};

/** Open requests across the portal. Everyone sees every queue, so the badge counts them all. */
export const pendingCount = async (actor: Actor, tree: OrgTree): Promise<number> => {
  if (!canOpenQueue(actor, tree)) return 0;
  return prisma.queue.count({ where: { status: 'REQUESTED' } });
};

/** Removes GIVEN queues untouched for 48 hours, with their links, together. */
export const cleanupQueues = async (now: number = Date.now()): Promise<number> => {
  const cutoff = new Date(now - 48 * 60 * 60 * 1000);
  const stale = await prisma.queue.findMany({
    where: { status: 'GIVEN', updatedAt: { lte: cutoff } },
    select: { id: true },
  });
  if (stale.length === 0) return 0;
  const ids = stale.map((q) => q.id);
  return prisma.$transaction(async (tx) => {
    await tx.queueLink.deleteMany({ where: { queueId: { in: ids } } });
    const { count } = await tx.queue.deleteMany({ where: { id: { in: ids }, status: 'GIVEN' } });
    return count;
  });
};
