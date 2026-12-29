import type { Prisma } from '../../../generated/prisma/client';

// stub, replaced at merge: T-417 (branch dc-api) owns the real file with these same exports and signatures.
// Only bumpUnreadForIn does its real work here, so the WhatsApp worker and its tests see the same client fields.

type Db = Prisma.TransactionClient;

export type DcMessageView = Record<string, unknown>;

export const dcMessageView = async (_viewer: unknown, msg: { id: bigint }): Promise<DcMessageView> => ({ id: msg.id.toString() });

export const dcUnreadTotal = async (db: Pick<Db, 'dcMember'>, userId: string): Promise<number> => {
  const agg = await db.dcMember.aggregate({ where: { userId, leftAt: null }, _sum: { unreadCount: true } });
  return agg._sum.unreadCount ?? 0;
};

/** Raises unreadCount for every active member and sets the client's last message fields from the IN message. */
export const bumpUnreadForIn = async (tx: Db, clientId: string, messageId: bigint): Promise<string[]> => {
  const msg = await tx.dcMessage.findUniqueOrThrow({ where: { id: messageId }, select: { createdAt: true } });
  await tx.directClient.update({ where: { id: clientId }, data: { lastMessageId: messageId, lastMessageAt: msg.createdAt, lastClientMessageAt: msg.createdAt } });
  const members = await tx.dcMember.findMany({ where: { clientId, leftAt: null }, select: { userId: true } });
  if (members.length) await tx.dcMember.updateMany({ where: { clientId, leftAt: null }, data: { unreadCount: { increment: 1 } } });
  return members.map((m) => m.userId);
};

export const publishDcMessage = async (_db: Db, _clientId: string, _messageId: bigint): Promise<void> => undefined;
export const publishDcStatus = async (_db: Db, _clientId: string, _messageId: bigint): Promise<void> => undefined;
export const publishDcClient = async (_db: Db, _clientId: string, _extraUserIds: string[] = []): Promise<void> => undefined;
export const publishDcRemoved = async (_db: Db, _clientId: string, _userIds: string[]): Promise<void> => undefined;
