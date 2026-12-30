import { Prisma } from '../../../generated/prisma/client';
import config from '../../config';
import { prisma } from '../../lib/prisma';
import { broadcast } from '../../lib/realtime';
import { MAX_GROUP_MEMBERS } from './conversation.validation';

// A project group always holds the sales person, the delivering team (Leader first) and the people
// assigned to the project, in that order of priority, up to the 30-member limit. ADR 0032: any member
// may add anyone else by hand, and the sync only adds: it never removes anyone.

const OPEN_STATUSES = ['NRA', 'WIP', 'REVISION', 'ISSUES'] as const;

export type ProjectGroupResult = { conversationId: string; added: string[]; removed: string[] };

const desiredMembers = async (projectId: string) => {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      id: true,
      name: true,
      salesPersonId: true,
      teamId: true,
      assignees: { select: { userId: true }, orderBy: { createdAt: 'asc' } },
      extraTeams: { select: { teamId: true }, orderBy: { createdAt: 'asc' } },
    },
  });
  if (!project) return null;
  // The whole team belongs to its projects' groups (ADR 0019): Leader first, then everyone else, so the cap keeps leaders.
  const team = project.teamId
    ? await prisma.membership.findMany({
        where: { unitId: project.teamId },
        select: { userId: true, position: true },
        orderBy: { position: 'asc' },
      })
    : [];
  // ADR 0142: the extra Operation teams after the main team, Leaders first.
  const extraIds = (project.extraTeams ?? []).map((t) => t.teamId).filter((t) => t !== project.teamId);
  const extra = extraIds.length
    ? await prisma.membership.findMany({ where: { unitId: { in: extraIds } }, select: { userId: true, position: true }, orderBy: { position: 'asc' } })
    : [];
  const ordered = [
    ...(project.salesPersonId ? [project.salesPersonId] : []),
    ...team.map((l) => l.userId),
    ...extra.map((l) => l.userId),
    ...project.assignees.map((a) => a.userId),
  ];
  const live = await prisma.user.findMany({
    where: { id: { in: ordered }, accountStatus: 'ACTIVE', deletedAt: null },
    select: { id: true },
  });
  const liveIds = new Set(live.map((u) => u.id));
  const unique = [...new Set(ordered)].filter((id) => liveIds.has(id));
  // A group needs someone to be its creator: the seller when known, otherwise the first member.
  const creatorId = project.salesPersonId && liveIds.has(project.salesPersonId) ? project.salesPersonId : unique[0];
  if (!creatorId) return null;
  return { project, memberIds: unique.slice(0, MAX_GROUP_MEMBERS), creatorId };
};

/**
 * Creates the project's group if it has none and makes its members match the project. Safe to
 * call again and again. Returns null when the project does not exist.
 */
export const syncProjectGroup = async (projectId: string): Promise<ProjectGroupResult | null> => {
  // ADR 0052: no project groups while chat is hidden; the daily reconcile catches up when it is back.
  if (!config.chat_enabled) return null;
  const wanted = await desiredMembers(projectId);
  if (!wanted) return null;
  const { project, memberIds, creatorId } = wanted;

  let conversation = await prisma.conversation.findUnique({ where: { projectId }, select: { id: true } });
  if (!conversation) {
    try {
      conversation = await prisma.conversation.create({
        data: {
          type: 'PROJECT',
          name: project.name,
          projectId,
          createdById: creatorId,
        },
        select: { id: true },
      });
    } catch (err) {
      // Two syncs at the same moment: the unique projectId lets one create it.
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
      conversation = await prisma.conversation.findUniqueOrThrow({ where: { projectId }, select: { id: true } });
    }
  }
  const conversationId = conversation.id;

  const current = await prisma.conversationMember.findMany({
    where: { conversationId, leftAt: null },
    select: { userId: true },
  });
  const currentIds = new Set(current.map((m) => m.userId));
  // Only add, in priority order, while there is room; hand-added people count towards the limit too.
  const room = Math.max(0, MAX_GROUP_MEMBERS - currentIds.size);
  const added = memberIds.filter((id) => !currentIds.has(id)).slice(0, room);
  const removed: string[] = [];

  if (added.length > 0) {
    await prisma.$transaction(async (tx) => {
      for (const userId of added) {
        await tx.conversationMember.upsert({
          where: { conversationId_userId: { conversationId, userId } },
          // addedById stays empty: the system added them, so nobody removes them by hand (ADR 0032).
          create: { conversationId, userId },
          update: { leftAt: null, role: 'MEMBER', addedById: null, joinedAt: new Date(), unreadCount: 0 },
        });
      }
    });
    await broadcast(added, { type: 'conversation', action: 'created', conversationId });
    const stay = [...currentIds];
    if (stay.length > 0) await broadcast(stay, { type: 'conversation', action: 'members', conversationId });
  }
  return { conversationId, added, removed };
};

/** For callers whose own change has already committed: a chat problem is logged, never raised. */
export const syncProjectGroupSafely = async (projectId: string): Promise<void> => {
  try {
    await syncProjectGroup(projectId);
  } catch (err) {
    console.error('Project group sync failed', projectId, (err as Error).message);
  }
};

/** Daily safety net: leaders who changed, people who were blocked, groups never created. */
export const reconcileProjectGroups = async (): Promise<{ checked: number }> => {
  const projects = await prisma.project.findMany({
    where: { OR: [{ status: { in: [...OPEN_STATUSES] } }, { conversation: { isNot: null } }] },
    select: { id: true },
  });
  for (const p of projects) await syncProjectGroupSafely(p.id);
  return { checked: projects.length };
};
