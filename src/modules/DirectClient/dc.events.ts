/**
 * ADR 0140 §8 and the contract's Realtime section: message views and live events for Direct Clients.
 * The WhatsApp worker (T-418) calls these exact functions. Publish only after the transaction has committed.
 *
 *   dcMessageView(viewer, msg)                 → Promise<DcMessageView>  msg is a row read with `dcMessageSelect`.
 *   bumpUnreadForIn(tx, clientId, messageId)   → Promise<string[]>       inside the transaction that saved an IN message:
 *                                                raises unreadCount for every active member and sets the client's
 *                                                lastMessageId, lastMessageAt and lastClientMessageAt to that message
 *                                                (its createdAt). Returns the member ids it raised.
 *   publishDcMessage(db, clientId, messageId)  → Promise<void>  `dc.message` to every active member and Super Admin,
 *                                                built per viewer (hidden roles never get the name or number); for an IN
 *                                                message also `dc.unread` with each member's new total.
 *   publishDcStatus(db, clientId, messageId)   → Promise<void>  `dc.status` (sendStatus, failReason) to the same people.
 *   publishDcClient(db, clientId, extraUserIds?) → Promise<void> `dc.client` (refetch header, panel and routing).
 *   publishDcRemoved(db, clientId, userIds)    → Promise<void>  `dc.removed` and `dc.unread` to people who left the chat.
 *   dcUnreadTotal(db, userId)                  → Promise<number> the Direct Clients badge count.
 *
 * `db` is the Prisma client or a transaction client. No event ever fails the caller: a failed push is only logged.
 */
import type { Prisma } from '../../../generated/prisma/client';
import { getOrgTree } from '../../authz/orgTree';
import { departmentKindOf } from '../../authz/rules';
import type { OrgTree } from '../../authz/types';
import { broadcast } from '../../lib/realtime';
import { presignDownload } from '../../lib/storage';
import { loadDcViewers, superAdminIds } from './dc.context';
import { dcBodyFor, dcClientLabelFor, dcSeesContacts, HIDDEN_LABEL, type DcContactInfo, type DcViewer } from './dc.view';

type Db = Prisma.TransactionClient;

const senderSelect = {
  fullName: true,
  memberships: { where: { unit: { type: 'TEAM' as const, isActive: true } }, select: { unitId: true, unit: { select: { name: true } } }, orderBy: { createdAt: 'asc' as const } },
} as const;

export const dcMessageSelect = {
  id: true,
  clientId: true,
  direction: true,
  kind: true,
  senderId: true,
  body: true,
  sendStatus: true,
  failReason: true,
  templateName: true,
  templateVars: true,
  clientEditedAt: true,
  clientDeletedAt: true,
  createdAt: true,
  client: { select: { name: true } },
  sender: { select: senderSelect },
  replyTo: { select: { id: true, direction: true, senderId: true, kind: true, body: true, templateVars: true, clientDeletedAt: true, sender: { select: senderSelect } } },
  attachments: { select: { id: true, fileName: true, mimeType: true, size: true, state: true, storageKey: true }, orderBy: { createdAt: 'asc' as const } },
} satisfies Prisma.DcMessageSelect;

export type DcMessageRow = Prisma.DcMessageGetPayload<{ select: typeof dcMessageSelect }>;
type SenderRow = { fullName: string; memberships: { unitId: string; unit: { name: string } }[] } | null;

export type DcMessageView = {
  id: string;
  direction: 'IN' | 'OUT';
  kind: 'TEXT' | 'FILE' | 'TEMPLATE' | 'AUTO_REPLY' | 'SYSTEM';
  body: string | null;
  /** ADR 0145: contact details in a client message. hidden = replaced by labels; spans are positions in `body`. */
  contact?: DcContactInfo;
  author: string;
  mine: boolean;
  replyTo: { id: string; author: string; body: string | null } | null;
  attachments: { id: string; fileName: string; mimeType: string; size: number; state: 'READY' | 'PENDING' | 'FAILED'; url: string | null; removed: boolean }[];
  sendStatus: 'QUEUED' | 'SENT' | 'DELIVERED' | 'READ' | 'FAILED' | null;
  failReason: string | null;
  templateName: string | null;
  edited: boolean;
  clientDeleted: boolean;
  createdAt: string;
};

export const AUTO_REPLY_AUTHOR = 'Auto reply';


/** "Raju · Code Crafters" for internal readers; the client never sees it. */
const ourAuthor = (s: SenderRow): string => {
  if (!s) return AUTO_REPLY_AUTHOR;
  const team = s.memberships[0]?.unit.name;
  return team ? `${s.fullName} · ${team}` : s.fullName;
};

const authorOf = (viewer: DcViewer, m: { direction: string; sender: SenderRow }, client: { id: string; name: string }): string =>
  m.direction === 'IN' ? dcClientLabelFor(viewer, client) : ourAuthor(m.sender);

export const dcMessageView = async (viewer: DcViewer, msg: DcMessageRow): Promise<DcMessageView> => {
  const deleted = msg.clientDeletedAt !== null;
  const attachments = await Promise.all(
    msg.attachments.map(async (a) => ({
      id: a.id,
      fileName: a.fileName,
      mimeType: a.mimeType,
      size: a.size,
      state: a.state,
      url: a.state === 'READY' && a.storageKey && !deleted ? await presignDownload(a.storageKey).catch(() => null) : null,
      // The retention job deleted the stored file (File/file.retention.ts).
      removed: a.state === 'READY' && !a.storageKey,
    })),
  );
  const client = { id: msg.clientId, name: msg.client.name };
  const shown = deleted ? { body: null } : dcBodyFor(viewer, msg.clientId, msg, client.name);
  return {
    id: msg.id.toString(),
    direction: msg.direction,
    kind: msg.kind,
    body: shown.body,
    ...(shown.contact ? { contact: shown.contact } : {}),
    author: authorOf(viewer, msg, client),
    mine: msg.senderId !== null && msg.senderId === viewer.roles.userId,
    replyTo: msg.replyTo
      ? {
          id: msg.replyTo.id.toString(),
          author: authorOf(viewer, msg.replyTo, client),
          body: msg.replyTo.clientDeletedAt ? null : dcBodyFor(viewer, msg.clientId, msg.replyTo, client.name).body,
        }
      : null,
    attachments: deleted ? [] : attachments,
    sendStatus: msg.sendStatus,
    failReason: msg.failReason,
    templateName: msg.templateName,
    edited: msg.clientEditedAt !== null,
    clientDeleted: deleted,
    createdAt: msg.createdAt.toISOString(),
  };
};

// ---------------------------------------------------------------- chat list items

export const dcChatClientSelect = {
  id: true,
  name: true,
  projectName: true,
  status: true,
  lastMessageId: true,
  lastMessageAt: true,
  lastClientMessageAt: true,
  team: { select: { name: true } },
} satisfies Prisma.DirectClientSelect;
export type DcChatClient = Prisma.DirectClientGetPayload<{ select: typeof dcChatClientSelect }>;

export const dcLastMessageSelect = {
  id: true,
  direction: true,
  kind: true,
  senderId: true,
  body: true,
  templateVars: true,
  clientDeletedAt: true,
  createdAt: true,
  sender: { select: senderSelect },
} satisfies Prisma.DcMessageSelect;
export type DcLastMessage = Prisma.DcMessageGetPayload<{ select: typeof dcLastMessageSelect }>;

export type DcChatItem = {
  clientId: string;
  title: string;
  subtitle: string;
  lastMessage: { body: string | null; mine: boolean; author: string; at: string } | null;
  unread: number;
  waiting: boolean;
  archived: boolean;
};

/** "Sumon (Operation)": first name and side, for the chat list. */
const listAuthor = (s: SenderRow, tree: OrgTree): string => {
  if (!s) return AUTO_REPLY_AUTHOR;
  const first = s.fullName.split(/\s+/)[0] || s.fullName;
  const kind = s.memberships.map((m) => departmentKindOf(tree, m.unitId)).find((k) => k === 'SALES' || k === 'OPERATION');
  return `${first} (${kind === 'SALES' ? 'Sales' : 'Operation'})`;
};

/** "Waiting" means the last message is IN: the client's last message is the chat's last message. */
export const isWaiting = (c: Pick<DcChatClient, 'lastClientMessageAt' | 'lastMessageAt'>): boolean =>
  !!c.lastClientMessageAt && !!c.lastMessageAt && c.lastClientMessageAt.getTime() >= c.lastMessageAt.getTime();

export const dcChatItem = (viewer: DcViewer, c: DcChatClient, last: DcLastMessage | null, unread: number, tree: OrgTree): DcChatItem => {
  const show = dcSeesContacts(viewer, c.id);
  return {
    clientId: c.id,
    title: show ? c.name : (c.projectName ?? HIDDEN_LABEL),
    subtitle: show ? (c.projectName ?? 'Direct client') : `Direct client · ${c.team?.name ?? 'No team'}`,
    lastMessage: last
      ? {
          body: last.clientDeletedAt ? null : dcBodyFor(viewer, c.id, last, c.name).body,
          mine: last.senderId !== null && last.senderId === viewer.roles.userId,
          author: last.direction === 'IN' ? dcClientLabelFor(viewer, c) : listAuthor(last.sender, tree),
          at: last.createdAt.toISOString(),
        }
      : null,
    unread,
    waiting: isWaiting(c),
    archived: c.status === 'ARCHIVED',
  };
};

// ---------------------------------------------------------------- unread

export const dcUnreadTotal = async (db: Pick<Db, 'dcMember'>, userId: string): Promise<number> => {
  const agg = await db.dcMember.aggregate({ where: { userId, leftAt: null }, _sum: { unreadCount: true } });
  return agg._sum.unreadCount ?? 0;
};

export const bumpUnreadForIn = async (tx: Db, clientId: string, messageId: bigint): Promise<string[]> => {
  const msg = await tx.dcMessage.findUniqueOrThrow({ where: { id: messageId }, select: { createdAt: true } });
  await tx.directClient.update({
    where: { id: clientId },
    data: { lastMessageId: messageId, lastMessageAt: msg.createdAt, lastClientMessageAt: msg.createdAt },
  });
  const members = await tx.dcMember.findMany({ where: { clientId, leftAt: null }, select: { userId: true } });
  if (members.length) await tx.dcMember.updateMany({ where: { clientId, leftAt: null }, data: { unreadCount: { increment: 1 } } });
  return members.map((m) => m.userId);
};

// ---------------------------------------------------------------- publishing

const activeMemberRows = (db: Db, clientId: string) =>
  db.dcMember.findMany({ where: { clientId, leftAt: null }, select: { userId: true, unreadCount: true } });

/** Active members and Super Admins: everyone who has this chat open. */
const audience = async (db: Db, clientId: string): Promise<{ ids: string[]; unread: Map<string, number> }> => {
  const [members, admins] = await Promise.all([activeMemberRows(db, clientId), superAdminIds(db)]);
  return { ids: [...new Set([...members.map((m) => m.userId), ...admins])], unread: new Map(members.map((m) => [m.userId, m.unreadCount])) };
};

/** One broadcast per distinct payload. */
const sendGrouped = async (items: { userId: string; event: unknown }[]): Promise<void> => {
  const groups = new Map<string, string[]>();
  for (const it of items) {
    const key = JSON.stringify(it.event);
    groups.set(key, [...(groups.get(key) ?? []), it.userId]);
  }
  await Promise.all([...groups.entries()].map(([key, ids]) => broadcast(ids, JSON.parse(key))));
};

const safely = async (what: string, run: () => Promise<void>): Promise<void> => {
  try {
    await run();
  } catch (err) {
    console.warn(`Direct Clients ${what} event failed`, (err as Error).message);
  }
};

export const publishDcMessage = (db: Db, clientId: string, messageId: bigint): Promise<void> =>
  safely('message', async () => {
    const [msg, client, aud, tree] = await Promise.all([
      db.dcMessage.findUnique({ where: { id: messageId }, select: dcMessageSelect }),
      db.directClient.findUnique({ where: { id: clientId }, select: dcChatClientSelect }),
      audience(db, clientId),
      getOrgTree(),
    ]);
    if (!msg || !client || msg.clientId !== clientId) return;
    const lastRow = client.lastMessageId ? await db.dcMessage.findUnique({ where: { id: client.lastMessageId }, select: dcLastMessageSelect }) : null;
    // ADR 0145: one lookup for the audience's contact grants (only active members count).
    const [viewers, grantRows] = await Promise.all([
      loadDcViewers(db, aud.ids, tree),
      db.dcContactAccess.findMany({ where: { clientId, userId: { in: [...aud.unread.keys()] } }, select: { userId: true } }),
    ]);
    const granted = new Set(grantRows.map((g) => g.userId));
    const items: { userId: string; event: unknown }[] = [];
    for (const [userId, base] of viewers) {
      if (!base.roles.live) continue;
      const viewer: DcViewer = granted.has(userId) ? { ...base, contactClientIds: new Set([clientId]) } : base;
      const message = await dcMessageView(viewer, msg);
      const chat = dcChatItem(viewer, client, lastRow, aud.unread.get(userId) ?? 0, tree);
      items.push({ userId, event: { type: 'dc.message', clientId, message, chat } });
    }
    await sendGrouped(items);
    if (msg.direction === 'IN') {
      const members = [...aud.unread.keys()];
      const totals = await Promise.all(members.map(async (u) => ({ userId: u, event: { type: 'dc.unread', count: await dcUnreadTotal(db, u) } })));
      await sendGrouped(totals);
    }
  });

export const publishDcStatus = (db: Db, clientId: string, messageId: bigint): Promise<void> =>
  safely('status', async () => {
    const msg = await db.dcMessage.findUnique({ where: { id: messageId }, select: { clientId: true, sendStatus: true, failReason: true } });
    if (!msg || msg.clientId !== clientId) return;
    const aud = await audience(db, clientId);
    await broadcast(aud.ids, { type: 'dc.status', clientId, messageId: messageId.toString(), sendStatus: msg.sendStatus, failReason: msg.failReason });
  });

export const publishDcClient = (db: Db, clientId: string, extraUserIds: string[] = []): Promise<void> =>
  safely('client', async () => {
    const aud = await audience(db, clientId);
    await broadcast([...new Set([...aud.ids, ...extraUserIds])], { type: 'dc.client', clientId });
  });

export const publishDcRemoved = (db: Db, clientId: string, userIds: string[]): Promise<void> =>
  safely('removed', async () => {
    const ids = [...new Set(userIds)];
    if (!ids.length) return;
    await broadcast(ids, { type: 'dc.removed', clientId });
    const totals = await Promise.all(ids.map(async (u) => ({ userId: u, event: { type: 'dc.unread', count: await dcUnreadTotal(db, u) } })));
    await sendGrouped(totals);
  });

/** `dc.unread` with the person's new total (after they read a chat). */
export const publishDcUnread = (db: Db, userId: string): Promise<void> =>
  safely('unread', async () => {
    await broadcast([userId], { type: 'dc.unread', count: await dcUnreadTotal(db, userId) });
  });
