import type { Request } from 'express';
import { z } from 'zod';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { workScope } from './work.access';
import { lineText, searchWhere } from './work.service';
import { readableMessages, unreadByProject } from './work.unread';

// ADR 0102 §20: the Messages page (GET /work/messages). One row per project conversation the person can open, the
// newest message first, with its last message and how many are unread. Opening the order marks it read, as before.

export const messagesQuerySchema = z.object({
  tab: z.enum(['unread', 'all']).default('unread'),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type MessagesQuery = z.infer<typeof messagesQuerySchema>;

export const listConversations = async (actor: Actor, tree: OrgTree, q: MessagesQuery) => {
  const scope = workScope(actor, tree);
  const project = searchWhere(q.q || undefined);
  const where = readableMessages(actor, scope, project);
  const skip = (q.page - 1) * q.limit;
  const [unread, projects] = await Promise.all([
    unreadByProject(actor, scope, project),
    prisma.project.count({ where: { workItems: { some: where } } }),
  ]);
  const ids =
    q.tab === 'unread'
      ? [...unread.entries()]
          .sort(([a, x], [b, y]) => y.lastAt.getTime() - x.lastAt.getTime() || a.localeCompare(b))
          .slice(skip, skip + q.limit)
          .map(([id]) => id)
      : (
          await prisma.workItem.groupBy({
            by: ['projectId'],
            where,
            orderBy: [{ _max: { createdAt: 'desc' } }, { projectId: 'asc' }],
            skip,
            take: q.limit,
          })
        ).map((g) => g.projectId);

  const [cards, lasts] = ids.length
    ? await Promise.all([
        prisma.project.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, orderNumber: true, clientUserId: true } }),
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
    if (!c || !l) return [];
    return [
      {
        projectId: id,
        clientName: c.clientUserId,
        name: c.name,
        orderNumber: c.orderNumber,
        unread: unread.get(id)?.count ?? 0,
        last: { text: lineText(l.kind, l.body, l.updateType), byName: l.createdBy.fullName, mine: l.createdBy.id === actor.id, side: l.fromSide, at: l.createdAt },
      },
    ];
  });
  const total = q.tab === 'unread' ? unread.size : projects;
  return { rows, meta: { page: q.page, limit: q.limit, total, totalPage: Math.ceil(total / q.limit), tabs: { unread: unread.size, all: projects } } };
};

/** GET /work/messages */
export const messagesHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  const { rows, meta } = await listConversations(req.actor, req.orgTree, messagesQuerySchema.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'Messages retrieved', data: rows, meta });
});
