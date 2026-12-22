import { randomUUID } from 'crypto';
import { Prisma } from '../../../generated/prisma/client';
import {
  canAddConversationMember,
  canCreateConversation,
  canDemoteAdmin,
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
import { checkAvatarKey } from '../File/avatar';
import { postSystemMessage } from '../Message/systemMessage';
import { activeMemberIds, NOT_FOUND, OPEN_CHAT, removeFromGroup, requireMember } from './conversation.access';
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

const memberUserSelect = {
  id: true,
  fullName: true,
  employeeId: true,
  avatarKey: true,
  accountStatus: true,
  deletedAt: true,
  designation: { select: { name: true } },
} as const;
type MemberUser = Prisma.UserGetPayload<{ select: typeof memberUserSelect }>;

/** A blocked or deleted person's photo is not offered (the file rule refuses it too). */
const photoOf = (u: { avatarKey: string | null; accountStatus: string; deletedAt: Date | null }) =>
  u.accountStatus === 'ACTIVE' && u.deletedAt === null ? u.avatarKey : null;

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

const conversationSelect = {
  id: true,
  type: true,
  name: true,
  description: true,
  avatarKey: true,
  projectId: true,
  // Only the Operation team's name is read from the project; the label follows the sheet and the Projects page.
  project: { select: { team: { select: { name: true } } } },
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
  pinnedAt: Date | null;
  lastReadMessageId: bigint | null;
};
type MemberRow = { userId: string; role: string; lastReadMessageId: bigint | null; addedById?: string | null; user: MemberUser };
type LastMessage = {
  id: bigint;
  body: string | null;
  type: string;
  senderId: string;
  deletedAt: Date | null;
  createdAt: Date;
};

const lastMessageSelect = { id: true, body: true, type: true, senderId: true, deletedAt: true, createdAt: true } as const;

/**
 * The chat-list preview for one reader: each conversation's last message, unless the reader hid it
 * ("Delete for me"), in which case the newest message they did not hide (ADR 0028).
 */
const lastMessagesFor = async (userId: string, convs: { id: string; lastMessageId: bigint | null }[]) => {
  const ids = convs.map((c) => c.lastMessageId).filter((v): v is bigint => v !== null);
  const result = new Map<string, LastMessage | null>();
  if (ids.length === 0) return result;
  const [lasts, hidden] = await Promise.all([
    prisma.message.findMany({ where: { id: { in: ids } }, select: lastMessageSelect }),
    prisma.messageHidden.findMany({ where: { userId, messageId: { in: ids } }, select: { messageId: true } }),
  ]);
  const byId = new Map(lasts.map((m) => [m.id, m]));
  const hiddenIds = new Set(hidden.map((h) => h.messageId));
  await Promise.all(
    convs.map(async (c) => {
      if (c.lastMessageId === null) return;
      if (!hiddenIds.has(c.lastMessageId)) {
        result.set(c.id, byId.get(c.lastMessageId) ?? null);
        return;
      }
      const visible = await prisma.message.findFirst({
        where: { conversationId: c.id, hiddenBy: { none: { userId } } },
        orderBy: { id: 'desc' },
        select: lastMessageSelect,
      });
      result.set(c.id, visible);
    }),
  );
  return result;
};

const shape = (c: ConversationRow, me: MyState, members: MemberRow[], last: LastMessage | null) => ({
  id: c.id,
  type: c.type,
  name: c.name,
  description: c.description,
  avatarKey: c.avatarKey,
  projectId: c.projectId,
  project: c.project ? { teamName: c.project.team?.name ?? null } : null,
  isArchived: c.isArchived,
  lastMessageAt: c.lastMessageAt,
  createdAt: c.createdAt,
  myRole: me.role,
  unreadCount: me.unreadCount,
  mutedUntil: me.mutedUntil,
  hidden: me.hiddenAt !== null,
  pinnedAt: me.pinnedAt,
  lastReadMessageId: me.lastReadMessageId === null ? null : me.lastReadMessageId.toString(),
  members: members.map((m) => ({
    userId: m.userId,
    role: m.role,
    fullName: m.user.fullName,
    employeeId: m.user.employeeId,
    designation: m.user.designation?.name ?? null,
    avatarKey: photoOf(m.user),
    // Where this person has read up to, for "Seen by". Members of a chat can see each other's.
    lastReadMessageId: m.lastReadMessageId === null ? null : m.lastReadMessageId.toString(),
    // ADR 0032: added by a person, not by the project sync; only these can be removed from a project group.
    addedByHand: !!m.addedById,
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
          pinnedAt: true,
          lastReadMessageId: true,
          addedById: true,
          user: { select: memberUserSelect },
        },
      },
    },
  });
  const mine = c.members.find((m) => m.userId === userId);
  if (!mine) throw new AppError(404, NOT_FOUND);
  const last = (await lastMessagesFor(userId, [c])).get(c.id) ?? null;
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

/** One-to-one chats were removed (ADR 0030): nobody can start one. */
export const refuseDirect = (): never => {
  throw new AppError(403, 'One-to-one chats are not available. Use a group.');
};

export const listMine = async (actor: Actor, query: ListConversationsQuery) => {
  if (!isLive(actor)) throw new AppError(403, FORBIDDEN);
  const where: Prisma.ConversationMemberWhereInput = {
    userId: actor.id,
    leftAt: null,
    hiddenAt: null,
    conversation: { ...OPEN_CHAT, isArchived: query.archived === 'true' },
  };
  const [total, rows] = await Promise.all([
    prisma.conversationMember.count({ where }),
    prisma.conversationMember.findMany({
      where,
      orderBy: [
        // Pinned chats first, the earliest pin on top. The archived list ignores pins.
        ...(query.archived === 'true' ? [] : [{ pinnedAt: { sort: 'asc' as const, nulls: 'last' as const } }]),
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
        pinnedAt: true,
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
  const lastByConv = await lastMessagesFor(actor.id, rows.map((r) => r.conversation));
  const data = rows.map((r) => {
    const { members, ...c } = r.conversation;
    return shape(c, r, members, lastByConv.get(c.id) ?? null);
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
  // Owner and Admins of an ordinary group change its name, photo and description (T-142).
  if (!canRenameConversation(actor, ref)) throw new AppError(403, FORBIDDEN);
  const avatarKey = input.avatarKey ? await checkAvatarKey(actor, input.avatarKey) : input.avatarKey;
  const before = await prisma.conversation.findUniqueOrThrow({ where: { id }, select: { description: true, avatarKey: true } });
  await prisma.conversation.update({
    where: { id },
    data: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.isArchived !== undefined ? { isArchived: input.isArchived } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(avatarKey !== undefined ? { avatarKey } : {}),
    },
  });
  await announce(await activeMemberIds(id), id, 'updated');
  if (input.name !== undefined && input.isArchived !== true) await note(id, actor.id, (n) => `${n.get(actor.id)} renamed the group to "${input.name}"`, [actor.id]);
  if (input.description !== undefined && input.description !== before.description) {
    await note(id, actor.id, (n) => `${n.get(actor.id)} ${input.description === null ? 'removed' : 'changed'} the group description`, [actor.id]);
  }
  if (avatarKey !== undefined && avatarKey !== before.avatarKey) {
    await note(id, actor.id, (n) => `${n.get(actor.id)} ${avatarKey === null ? 'removed' : 'changed'} the group photo`, [actor.id]);
  }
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
        update: { leftAt: null, role: 'MEMBER', addedById: actor.id, joinedAt: new Date(), unreadCount: 0, hiddenAt: null, pinnedAt: null },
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
  // The removed person loses the group completely: their own rows for it go in the same transaction (ADR 0030).
  await prisma.$transaction((tx) => removeFromGroup(tx, id, [targetUserId]));
  // Events go only to named users, so the removed person stops receiving this group at once.
  // They get one last event so their open tabs drop it (list, open chat, draft, notifications on screen).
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

/** The Owner or an Admin dismisses another Admin, who stays in the group as a Member (T-149). */
export const demoteMember = async (actor: Actor, id: string, targetUserId: string) => {
  const { ref } = await requireMember(actor, id);
  if (!canDemoteAdmin(actor, ref, targetUserId)) throw new AppError(403, FORBIDDEN);
  await prisma.conversationMember.update({
    where: { conversationId_userId: { conversationId: id, userId: targetUserId } },
    data: { role: 'MEMBER' },
  });
  await announce(await activeMemberIds(id), id, 'members');
  await note(id, actor.id, (n) => `${n.get(actor.id)} dismissed ${n.get(targetUserId)} as admin`, [actor.id, targetUserId]);
  return loadView(id, actor.id);
};

/**
 * Everyone a manager can still add to this group: active colleagues who are not already in it, with
 * their designation and whether they share a team with the caller (the "Your team" section).
 */
export const listAddable = async (actor: Actor, id: string, q: string) => {
  const { ref } = await requireMember(actor, id);
  const role = chatRoleOf(actor, ref);
  if (ref.type !== 'GROUP' || (role !== 'OWNER' && role !== 'ADMIN')) throw new AppError(403, FORBIDDEN);
  const term = q.trim();
  const myTeams = (
    await prisma.membership.findMany({ where: { userId: actor.id, unit: { type: 'TEAM' } }, select: { unitId: true } })
  ).map((m) => m.unitId);
  const rows = await prisma.user.findMany({
    where: {
      accountStatus: 'ACTIVE',
      deletedAt: null,
      id: { notIn: ref.members.map((m) => m.userId) },
      ...(term
        ? { OR: [{ fullName: { contains: term, mode: 'insensitive' } }, { employeeId: { contains: term, mode: 'insensitive' } }] }
        : {}),
    },
    select: {
      id: true,
      fullName: true,
      employeeId: true,
      avatarKey: true,
      designation: { select: { name: true } },
      memberships: { where: { unitId: { in: myTeams } }, select: { unitId: true }, take: 1 },
    },
    orderBy: { fullName: 'asc' },
    take: 200,
  });
  return rows.map((u) => ({
    id: u.id,
    fullName: u.fullName,
    employeeId: u.employeeId,
    avatarKey: u.avatarKey,
    designation: u.designation?.name ?? null,
    sharesTeam: u.memberships.length > 0,
  }));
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

export const MAX_PINNED_CHATS = 3;

/** Pins a chat to the top of the caller's own list, or removes the pin. Nobody else's list changes (ADR 0022). */
export const setPinned = async (actor: Actor, id: string, pinned: boolean) => {
  await requireMember(actor, id);
  const key = { conversationId_userId: { conversationId: id, userId: actor.id } };
  if (!pinned) {
    await prisma.conversationMember.update({ where: key, data: { pinnedAt: null } });
    return loadView(id, actor.id);
  }
  await prisma.$transaction(async (tx) => {
    // Lock the caller's memberships, always in the same order, so two pins at once cannot both pass
    // the limit and cannot deadlock each other.
    await tx.$queryRaw`SELECT id FROM conversation_members WHERE "userId" = ${actor.id}::uuid AND "leftAt" IS NULL ORDER BY id FOR UPDATE`;
    const mine = await tx.conversationMember.findUniqueOrThrow({ where: key, select: { pinnedAt: true, conversation: { select: { isArchived: true } } } });
    if (mine.pinnedAt) return;
    if (mine.conversation.isArchived) throw new AppError(409, 'An archived chat cannot be pinned');
    const count = await tx.conversationMember.count({ where: { userId: actor.id, leftAt: null, pinnedAt: { not: null }, conversation: { ...OPEN_CHAT, isArchived: false } } });
    if (count >= MAX_PINNED_CHATS) throw new AppError(409, `You can pin up to ${MAX_PINNED_CHATS} chats`);
    await tx.conversationMember.update({ where: key, data: { pinnedAt: new Date() } });
  });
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
