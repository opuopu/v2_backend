import type { Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { projectWhere, workScope } from './work.access';
import { listBaseWhere, OPEN_PROJECT_WHERE } from '../Project/project.service';
import { lineText, searchWhere } from './work.service';
import { readableMessages, unreadByProject, unreadTotal } from './work.unread';

// ADR 0102 §20: the Messages page (GET /work/messages). One row per project conversation the person can open, the
// newest message first, with its last message and how many are unread. After them come the running projects nobody has
// written on yet, so every project can be written to from here. Opening the chat marks it read. What the person archived
// for themselves (ADR 0085) is only under `archived`, which says so when something new came in.

export const messagesQuerySchema = z.object({
  tab: z.enum(['unread', 'all', 'archived']).default('unread'),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type MessagesQuery = z.infer<typeof messagesQuerySchema>;

export const listConversations = async (actor: Actor, tree: OrgTree, q: MessagesQuery) => {
  const scope = workScope(actor, tree);
  const mine = { userId: actor.id };
  const inArchive: Prisma.ProjectWhereInput = { archives: { some: mine } };
  const place: Prisma.ProjectWhereInput = q.tab === 'unread' ? {} : q.tab === 'archived' ? inArchive : { archives: { none: mine } };
  const project: Prisma.ProjectWhereInput = { AND: [searchWhere(q.q || undefined), place] };
  const where = readableMessages(actor, scope, project);
  const skip = (q.page - 1) * q.limit;
  const quiet = { AND: [projectWhere(scope, { noTeam: true }), project, ...(q.tab === 'archived' ? [] : [listBaseWhere(), OPEN_PROJECT_WHERE]), { workItems: { none: where } }] } satisfies Prisma.ProjectWhereInput;
  // The unread numbers are of everything the person sees, whatever they search for.
  const [unread, silent, archived] = await Promise.all([
    unreadByProject(actor, scope),
    q.tab === 'unread' ? 0 : prisma.project.count({ where: quiet }),
    prisma.threadArchive.findMany({ where: { ...mine, project: projectWhere(scope, { noTeam: true }) }, select: { projectId: true } }),
  ]);
  const listed = q.tab === 'unread' ? { AND: [where, { projectId: { in: [...unread.keys()] } }] } : where;
  const written = await prisma.project.count({ where: { workItems: { some: listed } } });
  // Every list is in the order of the time each row shows: its last message.
  const ids = (
    await prisma.workItem.groupBy({
      by: ['projectId'],
      where: listed,
      orderBy: [{ _max: { createdAt: 'desc' } }, { projectId: 'asc' }],
      skip,
      take: q.limit,
    })
  ).map((g) => g.projectId);
  if (ids.length < q.limit && silent > 0) {
    const rest = await prisma.project.findMany({ where: quiet, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: Math.max(0, skip - written), take: q.limit - ids.length, select: { id: true } });
    ids.push(...rest.map((r) => r.id));
  }

  const [cards, lasts] = ids.length
    ? await Promise.all([
        prisma.project.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, orderNumber: true, clientUserId: true, currentOrder: { select: { orderNumber: true } } } }),
        prisma.workItem.findMany({
          where: { AND: [where, { projectId: { in: ids } }] },
          orderBy: [{ projectId: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
          distinct: ['projectId'],
          select: { projectId: true, kind: true, body: true, updateType: true, fromSide: true, createdAt: true, createdBy: { select: { id: true, fullName: true } } },
        }),
      ])
    : [[], []];
  const cardOf = new Map(cards.map((c) => [c.id, c]));
  const lastOf = new Map(lasts.map((l) => [l.projectId, l]));
  const rows = ids.flatMap((id) => {
    const c = cardOf.get(id);
    const l = lastOf.get(id);
    if (!c) return [];
    return [
      {
        projectId: id,
        clientName: c.clientUserId,
        name: c.name,
        // The order the chat is on, as its heading says.
        orderNumber: c.currentOrder?.orderNumber ?? c.orderNumber,
        unread: unread.get(id)?.count ?? 0,
        last: l ? { text: lineText(l.kind, l.body, l.updateType), byName: l.createdBy.fullName, mine: l.createdBy.id === actor.id, side: l.fromSide, at: l.createdAt } : null,
      },
    ];
  });
  const total = written + silent;
  return { rows, meta: { page: q.page, limit: q.limit, total, totalPage: Math.ceil(total / q.limit), unread: unreadTotal(unread), archived: archived.length, archivedUnread: archived.reduce((n, a) => n + (unread.get(a.projectId)?.count ?? 0), 0) } };
};

/** GET /work/messages */
export const messagesHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  const { rows, meta } = await listConversations(req.actor, req.orgTree, messagesQuerySchema.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'Messages retrieved', data: rows, meta });
});
