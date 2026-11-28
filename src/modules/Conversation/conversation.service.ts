import { randomUUID } from 'crypto';
import { Prisma } from '../../../generated/prisma/client';
import {
  canAddConversationMember,
  canCreateConversation,
  canLeaveConversation,
  canTransferOwnership,
  chatRoleOf,
  canPromoteToAdmin,
  canRemoveConversationMember,
  canRenameConversation,
  isLive,
} from '../../authz/rules';
import type { Actor, Person } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { broadcast } from '../../lib/realtime';
import { postSystemMessage } from '../Message/systemMessage';
import { activeMemberIds, NOT_FOUND, requireMember } from './conversation.access';
import {
  MAX_GROUP_MEMBERS,
  MAX_GROUPS_PER_DAY,
  type CreateGroupInput,
  type ListConversationsQuery,
  type UpdateConversationInput,
} from './conversation.validation';

const FORBIDDEN = 'You are not allowed to do this';
const FOREVER = new Date('9999-12-31T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

const personSelect = { id: true, systemRole: true, accountStatus: true, deletedAt: true } as const;
type PersonRow = Prisma.UserGetPayload<{ select: typeof personSelect }>;

const personOf = (u: PersonRow): Person => ({
  id: u.id,
  systemRole: u.systemRole,
  accountStatus: u.accountStatus,
  deleted: u.deletedAt !== null,
  memberships: [],
});

const memberUserSelect = { id: true, fullName: true, employeeId: true } as const;

/** Tells the named users that their conversation list or a conversation changed. Clients refetch. */
const announce = (userIds: string[], conversationId: string, action: string) =>
  broadcast(userIds, { type: 'conversation', action, conversationId });

const nameOf = async (ids: string[]): Promise<Map<string, string>> => {
  const rows = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } });
  return new Map(rows.map((r) => [r.id, r.fullName]));
};

/** A history line in the group ("Ann added Bob"). Never fails the action it describes. */
const note = async (conversationId: string, aboutUserId: string, text: (n: Map<string, string>) => string, ids: string[]) => {
  try {
    const names = await nameOf(ids);
    await postSystemMessage({ conversationId, senderId: aboutUserId, clientId: `member-${randomUUID()}`, body: text(names) });
  } catch {
    /* the history line is a nicety; the change itself already happened */
  }
};

const directKeyOf = (a: string, b: string): string => (a < b ? `${a}:${b}` : `${b}:${a}`);

const conversationSelect = {
  id: true,
  type: true,
  name: true,
  projectId: true,
  isArchived: true,
  lastMessageId: true,
  lastMessageAt: true,
  createdAt: true,
} as const;
type ConversationRow = Prisma.ConversationGetPayload<{ select: typeof conversationSelect }>;

type MyState = {
  role: string;
  unreadCount: number;
  mutedUntil: Date | null;
  hiddenAt: Date | null;
  lastReadMessageId: bigint | null;
};
type MemberRow = { userId: string; role: string; lastReadMessageId: bigint | null; user: { id: string; fullName: string; employeeId: string } };
type LastMessage = {
  id: bigint;
  body: string | null;
  type: string;
  senderId: string;
  deletedAt: Date | null;
  createdAt: Date;
};

const lastMessageSelect = { id: true, body: true, type: true, senderId: true, deletedAt: true, createdAt: true } as const;

const shape = (c: ConversationRow, me: MyState, members: MemberRow[], last: LastMessage | null) => ({
  id: c.id,
  type: c.type,
  name: c.name,
  projectId: c.projectId,
  isArchived: c.isArchived,
  lastMessageAt: c.lastMessageAt,
  createdAt: c.createdAt,
  myRole: me.role,
  unreadCount: me.unreadCount,
  mutedUntil: me.mutedUntil,
  hidden: me.hiddenAt !== null,
  lastReadMessageId: me.lastReadMessageId === null ? null : me.lastReadMessageId.toString(),
  members: members.map((m) => ({
    userId: m.userId,
    role: m.role,
    fullName: m.user.fullName,
    employeeId: m.user.employeeId,
    // Where this person has read up to, for "Seen by". Members of a chat can see each other's.
    lastReadMessageId: m.lastReadMessageId === null ? null : m.lastReadMessageId.toString(),
  })),
  lastMessage: last
    ? {
        id: last.id.toString(),
        senderId: last.senderId,
        type: last.type,
        body: last.deletedAt ? null : last.body,
        deleted: last.deletedAt !== null,
        createdAt: last.createdAt,
      }
    : null,
});

export const loadView = async (conversationId: string, userId: string) => {
  const c = await prisma.conversation.findUniqueOrThrow({
    where: { id: conversationId },
    select: {
      ...conversationSelect,
      members: {
        where: { leftAt: null },
        select: {
          userId: true,
          role: true,
          unreadCount: true,
          mutedUntil: true,
          hiddenAt: true,
          lastReadMessageId: true,
          user: { select: memberUserSelect },
        },
      },
    },
  });
  const mine = c.members.find((m) => m.userId === userId);
  if (!mine) throw new AppError(404, NOT_FOUND);
  const last = c.lastMessageId
    ? await prisma.message.findUnique({ where: { id: c.lastMessageId }, select: lastMessageSelect })
    : null;
  return shape(c, mine, c.members, last);
};

const requireCreator = (actor: Actor) => {
  if (!canCreateConversation(actor)) throw new AppError(403, FORBIDDEN);
};

const liveUsers = async (ids: string[]) => {
  const users = await prisma.user.findMany({ where: { id: { in: ids } }, select: personSelect });
  return users.map(personOf).filter(isLive);
};

export const createGroup = async (actor: Actor, input: CreateGroupInput) => {
  requireCreator(actor);
  const memberIds = [...new Set(input.memberIds)].filter((id) => id !== actor.id);
  if (memberIds.length + 1 > MAX_GROUP_MEMBERS) {
    throw new AppError(400, `A group can have up to ${MAX_GROUP_MEMBERS} members`);
  }
  const live = await liveUsers(memberIds);
  if (live.length !== memberIds.length) throw new AppError(400, 'Some people cannot be added to a group');

  const since = new Date(Date.now() - DAY_MS);
  const created = await prisma.$transaction(async (tx) => {
    const today = await tx.conversation.count({
      where: { type: 'GROUP', createdById: actor.id, createdAt: { gte: since } },
    });
    if (today >= MAX_GROUPS_PER_DAY) {
      throw new AppError(429, `You can create up to ${MAX_GROUPS_PER_DAY} groups a day`);
    }
    return tx.conversation.create({
      data: {
        type: 'GROUP',
        name: input.name,
        createdById: actor.id,
        members: {
          create: [
            { userId: actor.id, role: 'OWNER' },
            ...memberIds.map((userId) => ({ userId, role: 'MEMBER' as const, addedById: actor.id })),
          ],
        },
      },
      select: { id: true },
    });
  });
  await announce([actor.id, ...memberIds], created.id, 'created');
  await note(created.id, actor.id, (n) => `${n.get(actor.id)} created this group`, [actor.id]);
  return loadView(created.id, actor.id);
};

export const findOrCreateDirect = async (actor: Actor, userId: string) => {
  requireCreator(actor);
  if (userId === actor.id) throw new AppError(400, 'You cannot start a chat with yourself');
  const live = await liveUsers([userId]);
  if (live.length !== 1) throw new AppError(404, 'Person not found');

  const directKey = directKeyOf(actor.id, userId);
  let existing = await prisma.conversation.findUnique({ where: { directKey }, select: { id: true } });
  let isNew = false;
  if (!existing) {
    try {
      existing = await prisma.conversation.create({
        data: {
          type: 'DIRECT',
          directKey,
          createdById: actor.id,
          members: { create: [{ userId: actor.id }, { userId }] },
        },
        select: { id: true },
      });
      isNew = true;
    } catch (err) {
      // Two people opening the chat at the same moment: the unique key lets one win.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        existing = await prisma.conversation.findUnique({ where: { directKey }, select: { id: true } });
      } else {
        throw err;
      }
    }
  }
  if (!existing) throw new AppError(500, 'Could not open the chat');

  // Opening a chat the caller hid brings it back.
  await prisma.conversationMember.updateMany({
    where: { conversationId: existing.id, userId: actor.id, hiddenAt: { not: null } },
    data: { hiddenAt: null },
  });
  if (isNew) await announce([actor.id, userId], existing.id, 'created');
  return loadView(existing.id, actor.id);
};

export const listMine = async (actor: Actor, query: ListConversationsQuery) => {
  if (!isLive(actor)) throw new AppError(403, FORBIDDEN);
  const where: Prisma.ConversationMemberWhereInput = {
    userId: actor.id,
    leftAt: null,
    hiddenAt: null,
    conversation: { isArchived: query.archived === 'true' },
  };
  const [total, rows] = await Promise.all([
    prisma.conversationMember.count({ where }),
    prisma.conversationMember.findMany({
      where,
      orderBy: [
        { conversation: { lastMessageAt: { sort: 'desc', nulls: 'last' } } },
        { conversation: { createdAt: 'desc' } },
      ],
      skip: (query.page - 1) * query.limit,
      take: query.limit,
      select: {
        role: true,
        unreadCount: true,
        mutedUntil: true,
        hiddenAt: true,
        lastReadMessageId: true,
        conversation: {
          select: {
            ...conversationSelect,
            members: {
              where: { leftAt: null },
              select: { userId: true, role: true, lastReadMessageId: true, user: { select: memberUserSelect } },
            },
          },
        },
      },
    }),
  ]);
  const lastIds = rows.map((r) => r.conversation.lastMessageId).filter((v): v is bigint => v !== null);
  const lasts = lastIds.length
    ? await prisma.message.findMany({ where: { id: { in: lastIds } }, select: lastMessageSelect })
    : [];
  const lastById = new Map(lasts.map((m) => [m.id, m]));
  const data = rows.map((r) => {
    const { members, ...c } = r.conversation;
    return shape(c, r, members, c.lastMessageId ? (lastById.get(c.lastMessageId) ?? null) : null);
  });
  return {
    data,
    meta: { page: query.page, limit: query.limit, total, totalPage: Math.max(1, Math.ceil(total / query.limit)) },
  };
};

export const getOne = async (actor: Actor, id: string) => {
  await requireMember(actor, id);
  return loadView(id, actor.id);
};

export const updateConversation = async (actor: Actor, id: string, input: UpdateConversationInput) => {
  const { ref } = await requireMember(actor, id);
  if (!canRenameConversation(actor, ref)) throw new AppError(403, FORBIDDEN);
  await prisma.conversation.update({
    where: { id },
    data: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.isArchived !== undefined ? { isArchived: input.isArchived } : {}),
    },
  });
  await announce(await activeMemberIds(id), id, 'updated');
  if (input.name !== undefined && input.isArchived !== true) await note(id, actor.id, (n) => `${n.get(actor.id)} renamed the group to "${input.name}"`, [actor.id]);
  return loadView(id, actor.id);
};

export const addMembers = async (actor: Actor, id: string, userIds: string[]) => {
  const { ref } = await requireMember(actor, id);
  const ids = [...new Set(userIds)];
  const users = (await prisma.user.findMany({ where: { id: { in: ids } }, select: personSelect })).map(personOf);
  if (users.length !== ids.length) throw new AppError(400, 'Some people cannot be added to this group');
  for (const target of users) {
    if (ref.members.some((m) => m.userId === target.id)) throw new AppError(409, 'Already a member');
    if (!canAddConversationMember(actor, ref, target)) throw new AppError(403, FORBIDDEN);
  }
  await prisma.$transaction(async (tx) => {
    // Serialise adds so two managers cannot push the group past the limit together.
    await tx.$queryRaw`SELECT id FROM conversations WHERE id = ${id}::uuid FOR UPDATE`;
    const current = await tx.conversationMember.count({ where: { conversationId: id, leftAt: null } });
    if (current + ids.length > MAX_GROUP_MEMBERS) {
      throw new AppError(400, `A group can have up to ${MAX_GROUP_MEMBERS} members`);
    }
    for (const userId of ids) {
      // Someone who left earlier comes back as an ordinary member and sees the full history.
      await tx.conversationMember.upsert({
        where: { conversationId_userId: { conversationId: id, userId } },
        create: { conversationId: id, userId, addedById: actor.id },
        update: { leftAt: null, role: 'MEMBER', addedById: actor.id, joinedAt: new Date(), unreadCount: 0, hiddenAt: null },
      });
    }
  });
  await announce(await activeMemberIds(id), id, 'members');
  await note(id, actor.id, (n) => `${n.get(actor.id)} added ${ids.map((i) => n.get(i)).join(', ')}`, [actor.id, ...ids]);
  return loadView(id, actor.id);
};

export const removeMember = async (actor: Actor, id: string, targetUserId: string) => {
  const { ref } = await requireMember(actor, id);
  if (!canRemoveConversationMember(actor, ref, targetUserId)) throw new AppError(403, FORBIDDEN);
  await prisma.conversationMember.update({
    where: { conversationId_userId: { conversationId: id, userId: targetUserId } },
    data: { leftAt: new Date() },
  });
  // Events go only to named users, so the removed person stops receiving this group at once.
  // They get one last event so their client drops it from the list.
  await announce([targetUserId], id, 'removed');
  await announce(await activeMemberIds(id), id, 'members');
  await note(id, actor.id, (n) => `${n.get(actor.id)} removed ${n.get(targetUserId)}`, [actor.id, targetUserId]);
  return loadView(id, actor.id);
};

export const promoteMember = async (actor: Actor, id: string, targetUserId: string) => {
  const { ref } = await requireMember(actor, id);
  if (!canPromoteToAdmin(actor, ref, targetUserId)) throw new AppError(403, FORBIDDEN);
  await prisma.conversationMember.update({
    where: { conversationId_userId: { conversationId: id, userId: targetUserId } },
    data: { role: 'ADMIN' },
  });
  await announce(await activeMemberIds(id), id, 'members');
  await note(id, actor.id, (n) => `${n.get(actor.id)} made ${n.get(targetUserId)} an admin`, [actor.id, targetUserId]);
  return loadView(id, actor.id);
};

/** Everyone a manager can still add to this group: active colleagues who are not already in it. */
export const listAddable = async (actor: Actor, id: string, q: string) => {
  const { ref } = await requireMember(actor, id);
  const role = chatRoleOf(actor, ref);
  if (ref.type !== 'GROUP' || (role !== 'OWNER' && role !== 'ADMIN')) throw new AppError(403, FORBIDDEN);
  const term = q.trim();
  return prisma.user.findMany({
    where: {
      accountStatus: 'ACTIVE',
      deletedAt: null,
      id: { notIn: ref.members.map((m) => m.userId) },
      ...(term
        ? { OR: [{ fullName: { contains: term, mode: 'insensitive' } }, { employeeId: { contains: term, mode: 'insensitive' } }] }
        : {}),
    },
    select: { id: true, fullName: true, employeeId: true },
    orderBy: { fullName: 'asc' },
    take: 200,
  });
};

export const TRANSFER_FIRST = 'Make another member the owner before you leave';

export const leave = async (actor: Actor, id: string) => {
  const { ref } = await requireMember(actor, id);
  if (ref.type === 'GROUP' && chatRoleOf(actor, ref) === 'OWNER' && ref.members.length > 1) {
    throw new AppError(409, TRANSFER_FIRST);
  }
  if (!canLeaveConversation(actor, ref)) throw new AppError(403, FORBIDDEN);
  const others = ref.members.filter((m) => m.userId !== actor.id);
  if (others.length === 0) {
    // The last member is leaving: the group and its messages are deleted for good.
    await prisma.$transaction([
      prisma.message.deleteMany({ where: { conversationId: id } }),
      prisma.conversation.delete({ where: { id } }),
    ]);
    await announce([actor.id], id, 'removed');
    return { left: true, deleted: true };
  }
  await prisma.conversationMember.update({
    where: { conversationId_userId: { conversationId: id, userId: actor.id } },
    data: { leftAt: new Date() },
  });
  await announce([actor.id], id, 'removed');
  await announce(await activeMemberIds(id), id, 'members');
  await note(id, actor.id, (n) => `${n.get(actor.id)} left`, [actor.id]);
  return { left: true, deleted: false };
};

export const transferOwnership = async (actor: Actor, id: string, targetUserId: string) => {
  const { ref } = await requireMember(actor, id);
  if (!canTransferOwnership(actor, ref, targetUserId)) throw new AppError(403, FORBIDDEN);
  await prisma.$transaction([
    prisma.conversationMember.update({
      where: { conversationId_userId: { conversationId: id, userId: actor.id } },
      data: { role: 'ADMIN' },
    }),
    prisma.conversationMember.update({
      where: { conversationId_userId: { conversationId: id, userId: targetUserId } },
      data: { role: 'OWNER' },
    }),
  ]);
  await announce(await activeMemberIds(id), id, 'members');
  await note(id, actor.id, (n) => `${n.get(actor.id)} made ${n.get(targetUserId)} the owner`, [actor.id, targetUserId]);
  return loadView(id, actor.id);
};

/** Hiding is for one-to-one chats only (C-3). A new message brings the chat back (T-068). */
export const setHidden = async (actor: Actor, id: string, hidden: boolean) => {
  const { ref } = await requireMember(actor, id);
  if (ref.type !== 'DIRECT') throw new AppError(400, 'Only one-to-one chats can be hidden');
  await prisma.conversationMember.update({
    where: { conversationId_userId: { conversationId: id, userId: actor.id } },
    data: { hiddenAt: hidden ? new Date() : null },
  });
  await announce([actor.id], id, hidden ? 'removed' : 'created');
  return loadView(id, actor.id);
};

export const setMute = async (actor: Actor, id: string, duration: '8h' | '1w' | 'always' | 'off') => {
  await requireMember(actor, id);
  const mutedUntil =
    duration === 'off'
      ? null
      : duration === 'always'
        ? FOREVER
        : new Date(Date.now() + (duration === '8h' ? 8 * 3600_000 : 7 * DAY_MS));
  await prisma.conversationMember.update({
    where: { conversationId_userId: { conversationId: id, userId: actor.id } },
    data: { mutedUntil },
  });
  return loadView(id, actor.id);
};

/** The project's group, for the "Open chat" button. Members only; everyone else gets 404. */
export const getByProject = async (actor: Actor, projectId: string) => {
  const found = await prisma.conversation.findUnique({ where: { projectId }, select: { id: true } });
  if (!found) throw new AppError(404, NOT_FOUND);
  await requireMember(actor, found.id);
  return loadView(found.id, actor.id);
};
