import type { Prisma } from '../../../generated/prisma/client';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { OPEN_PROJECT_WHERE } from '../Project/project.service';
import { hidesBdtOrderId, projectWhere, workScope } from '../Work/work.access';
import { lineText, loadProject, teamNamesOf } from '../Work/work.service';
import { readableMessages, unreadByProject } from '../Work/work.unread';

// ADR 0156: a person pins up to 5 chats to the top of their own Messages list. A chat is a project, as the list
// identifies it (projectId). Pins are the caller's own: they never change anyone else's list. Archiving a chat unpins it.

export const MAX_PINS = 5;
export const TOO_MANY_PINS = `You can pin up to ${MAX_PINS} chats. Unpin one first.`;
export const ARCHIVED_NO_PIN = 'Move this chat back from Archived to pin it.';

type PinDb = Pick<Prisma.TransactionClient, 'chatPin'>;

/** Removes the person's pin on a chat, if there is one. Called when they archive it. */
export const unpinChat = (db: PinDb, userId: string, projectId: string) => db.chatPin.deleteMany({ where: { userId, projectId } });

/** Pins on chats the person has archived are dropped, so archiving always unpins. */
const dropArchivedPins = (userId: string) => prisma.chatPin.deleteMany({ where: { userId, project: { archives: { some: { userId } } } } });

/**
 * GET /pins: the caller's pinned chats that are in their Messages list (not archived, still readable), each as the
 * list shows it, the newest message first.
 */
export const listPins = async (actor: Actor, tree: OrgTree) => {
  await dropArchivedPins(actor.id);
  const pins = await prisma.chatPin.findMany({ where: { userId: actor.id }, select: { projectId: true, pinnedAt: true } });
  if (pins.length === 0) return [];
  const scope = workScope(actor, tree);
  const ids = pins.map((p) => p.projectId);
  const pinnedAt = new Map(pins.map((p) => [p.projectId, p.pinnedAt]));
  // Only what the All chats list has: a delivered BDT order leaves Messages, a project nobody wrote on shows while it runs.
  const kept: Prisma.ProjectWhereInput = scope.bdtTeam ? { OR: [{ teamId: null }, { teamId: { not: scope.bdtTeam } }, OPEN_PROJECT_WHERE] } : {};
  const project: Prisma.ProjectWhereInput = { AND: [{ id: { in: ids } }, { archives: { none: { userId: actor.id } } }, kept] };
  const where = readableMessages(actor, scope, project);
  const [cards, lasts, unread] = await Promise.all([
    prisma.project.findMany({
      where: { AND: [projectWhere(scope, { noTeam: true }), project, { OR: [{ workItems: { some: where } }, { AND: [{ notInSheetAt: null }, OPEN_PROJECT_WHERE] }] }] },
      select: { id: true, name: true, orderNumber: true, clientUserId: true, profileName: true, teamId: true, team: { select: { name: true } }, extraTeams: { orderBy: { createdAt: 'asc' }, select: { team: { select: { name: true } } } }, currentOrder: { select: { orderNumber: true } } },
    }),
    prisma.workItem.findMany({
      where,
      orderBy: [{ projectId: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
      distinct: ['projectId'],
      select: { projectId: true, kind: true, body: true, updateType: true, fromSide: true, createdAt: true, createdBy: { select: { id: true, fullName: true } } },
    }),
    unreadByProject(actor, scope, { id: { in: ids } }),
  ]);
  // A pin on a chat that left the person's list (no longer theirs to see, a delivered BDT order) goes, so it never
  // takes one of the 5 places unseen.
  const gone = ids.filter((id) => !cards.some((c) => c.id === id));
  if (gone.length) await prisma.chatPin.deleteMany({ where: { userId: actor.id, projectId: { in: gone } } });
  const lastOf = new Map(lasts.map((l) => [l.projectId, l]));
  const rows = cards.map((c) => {
    const l = lastOf.get(c.id);
    return {
      projectId: c.id,
      clientName: c.clientUserId,
      name: c.name,
      orderNumber: hidesBdtOrderId(scope, c) ? null : (c.currentOrder?.orderNumber ?? c.orderNumber),
      profile: c.profileName,
      team: (!!c.teamId && c.teamId === scope.bdtTeam) || (!scope.all && scope.salesTeams.size === 0 && !scope.opsManager) ? null : (teamNamesOf(c) ?? 'Needs a team'),
      bdt: !!c.teamId && c.teamId === scope.bdtTeam,
      unread: unread.get(c.id)?.count ?? 0,
      last: l ? { text: lineText(l.kind, l.body, l.updateType), byName: l.createdBy.fullName, mine: l.createdBy.id === actor.id, side: l.fromSide, at: l.createdAt } : null,
      pinnedAt: pinnedAt.get(c.id) as Date,
    };
  });
  // The newest message first; a chat nobody wrote on goes by when it was pinned.
  const at = (r: (typeof rows)[number]) => (r.last?.at ?? r.pinnedAt).getTime();
  return rows.sort((a, b) => at(b) - at(a) || a.projectId.localeCompare(b.projectId));
};

/** PUT /pins/:projectId: pins a chat the caller can open. A 6th pin is refused. Pinning a pinned chat changes nothing. */
export const pinChat = async (actor: Actor, tree: OrgTree, projectId: string): Promise<{ pinned: true }> => {
  await loadProject(workScope(actor, tree), projectId, { noTeam: true });
  if ((await prisma.threadArchive.count({ where: { userId: actor.id, projectId } })) > 0) throw new AppError(409, ARCHIVED_NO_PIN);
  // Drops pins on chats the caller archived or can no longer open, so a hidden pin never takes a place.
  await dropArchivedPins(actor.id);
  await listPins(actor, tree);
  await prisma.$transaction(async (tx) => {
    // One pin change per person at a time, so two quick pins cannot pass the limit together.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`pins:${actor.id}`}))`;
    if (await tx.chatPin.findUnique({ where: { userId_projectId: { userId: actor.id, projectId } }, select: { userId: true } })) return;
    if ((await tx.chatPin.count({ where: { userId: actor.id } })) >= MAX_PINS) throw new AppError(409, TOO_MANY_PINS);
    await tx.chatPin.createMany({ data: [{ userId: actor.id, projectId }], skipDuplicates: true });
  });
  return { pinned: true };
};

/** DELETE /pins/:projectId: removes the caller's own pin. Nothing happens when the chat was not pinned. */
export const removePin = async (actor: Actor, projectId: string): Promise<{ pinned: false }> => {
  await unpinChat(prisma, actor.id, projectId);
  return { pinned: false };
};
