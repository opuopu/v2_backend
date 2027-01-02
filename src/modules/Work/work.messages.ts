import type { Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { hidesBdtOrderId, projectWhere, workScope } from './work.access';
import { OPEN_PROJECT_WHERE } from '../Project/project.service';
import { lineText, searchWhere, teamNamesOf } from './work.service';
import { readableMessages, unreadByProject, unreadTotal } from './work.unread';
import { renderMentionTexts, unreadMentionsByProject } from './work.mentions';

// ADR 0102 §20: the Messages page (GET /work/messages). One row per project conversation the person can open, the
// newest message first, with its last message and how many are unread. After them come the running projects nobody has
// written on yet, so every project can be written to from here. Opening the chat marks it read. What the person archived
// for themselves (ADR 0085) is only under `archived`, which says so when something new came in.

/** Matches no row. */
const NO_ID = '00000000-0000-0000-0000-000000000000';

export const messagesQuerySchema = z.object({
  tab: z.enum(['unread', 'all', 'archived']).default('unread'),
  /** ADR 0104: only the running BDT orders. */
  bdt: z.enum(['1']).optional(),
  /** Only chats with unread messages, inside the tab (all or archived) and the search. */
  unread: z.enum(['1']).optional(),
  /** ADR 0159: only chats with an unread mention of me. */
  mentions: z.enum(['1']).optional(),
  profileId: z.string().uuid().optional(),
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
  // The unread numbers are of everything the person sees, whatever they search for.
  const unread = await unreadByProject(actor, scope);
  // ADR 0159: unread mentions of everything the person sees, like the unread numbers.
  const mentionsOf = await unreadMentionsByProject(actor, readableMessages(actor, scope));
  const onlyUnread = q.tab === 'unread' || q.unread === '1' || q.mentions === '1';
  // ADR 0104: a BDT order leaves Messages once it is delivered (Orders keeps it).
  const bdtOrder = { teamId: scope.bdtTeam ?? NO_ID } satisfies Prisma.ProjectWhereInput;
  const bdtRunning: Prisma.ProjectWhereInput = { AND: [bdtOrder, OPEN_PROJECT_WHERE] };
  const kept: Prisma.ProjectWhereInput = scope.bdtTeam ? (q.bdt ? bdtRunning : { OR: [{ teamId: null }, { teamId: { not: scope.bdtTeam } }, OPEN_PROJECT_WHERE] }) : q.bdt ? { id: NO_ID } : {};
  const project: Prisma.ProjectWhereInput = { AND: [searchWhere(q.q || undefined), place, kept, q.profileId ? { profileId: q.profileId } : {}] };
  const where = readableMessages(actor, scope, project);
  const skip = (q.page - 1) * q.limit;
  // Threads of every month are listed; only a project gone from the current tab and closed ones are left out.
  const quiet = { AND: [projectWhere(scope, { noTeam: true }), project, ...(q.tab === 'archived' ? [] : [{ notInSheetAt: null }, OPEN_PROJECT_WHERE]), { workItems: { none: where } }] } satisfies Prisma.ProjectWhereInput;
  const mineBdt: Prisma.ProjectWhereInput = { AND: [projectWhere(scope), bdtRunning, { archives: { none: mine } }] };
  const [bdtIds, silent, archived] = await Promise.all([
    scope.bdtTeam ? prisma.project.findMany({ where: mineBdt, select: { id: true } }) : [],
    onlyUnread ? 0 : prisma.project.count({ where: quiet }),
    prisma.threadArchive.findMany({ where: { ...mine, project: projectWhere(scope, { noTeam: true }) }, select: { projectId: true } }),
  ]);
  const unreadIds = q.mentions === '1' ? [...mentionsOf.keys()] : [...unread.keys()];
  const listed = onlyUnread ? { AND: [where, { projectId: { in: unreadIds } }] } : where;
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
        prisma.project.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, orderNumber: true, clientUserId: true, profileName: true, teamId: true, team: { select: { name: true } }, extraTeams: { orderBy: { createdAt: 'asc' }, select: { team: { select: { name: true } } } }, currentOrder: { select: { orderNumber: true } } } }),
        prisma.workItem.findMany({
          where: { AND: [where, { projectId: { in: ids } }] },
          orderBy: [{ projectId: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
          distinct: ['projectId'],
          select: { projectId: true, kind: true, body: true, updateType: true, fromSide: true, createdAt: true, createdBy: { select: { id: true, fullName: true } } },
        }),
      ])
    : [[], []];
  const cardOf = new Map(cards.map((c) => [c.id, c]));
  const plain = await renderMentionTexts(lasts.map((l) => l.body));
  lasts.forEach((l, n) => (l.body = plain[n]));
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
        orderNumber: hidesBdtOrderId(scope, c) ? null : (c.currentOrder?.orderNumber ?? c.orderNumber),
        profile: c.profileName,
        // ADR 0106: a client may have one thread for each team. A team's own people need no name; BDT is marked as such.
        team: (!!c.teamId && c.teamId === scope.bdtTeam) || (!scope.all && scope.salesTeams.size === 0 && !scope.opsManager) ? null : (teamNamesOf(c) ?? 'Needs a team'),
        bdt: !!c.teamId && c.teamId === scope.bdtTeam,
        unread: unread.get(id)?.count ?? 0,
        unreadMentions: mentionsOf.get(id) ?? 0,
        last: l ? { text: lineText(l.kind, l.body, l.updateType), byName: l.createdBy.fullName, mine: l.createdBy.id === actor.id, side: l.fromSide, at: l.createdAt } : null,
      },
    ];
  });
  const total = written + silent;
  return { rows, meta: { page: q.page, limit: q.limit, total, totalPage: Math.ceil(total / q.limit), unread: unreadTotal(unread), bdt: bdtIds.length, bdtUnread: bdtIds.reduce((n, p) => n + (unread.get(p.id)?.count ?? 0), 0), archived: archived.length, archivedUnread: archived.reduce((n, a) => n + (unread.get(a.projectId)?.count ?? 0), 0), unreadMentions: [...mentionsOf.values()].reduce((n, c) => n + c, 0) } };
};

/** GET /work/messages */
export const messagesHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  const { rows, meta } = await listConversations(req.actor, req.orgTree, messagesQuerySchema.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'Messages retrieved', data: rows, meta });
});
