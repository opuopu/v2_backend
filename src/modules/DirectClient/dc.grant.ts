import type { Prisma } from '../../../generated/prisma/client';
import { loadDcViewers } from './dc.context';
import type { DcNoticeClient } from './dc.notify';

// ADR 0144 §6: adding someone to a chat gives them Direct Clients chat access if they lack it. Only `useChats` is
// turned on (chats they are a member of); the other flags stay as they were. Removing someone never takes it away.

type Db = Prisma.TransactionClient;

/** Call inside the save's transaction, for the people it adds. Returns the ids that got access. */
export const grantChatAccess = async (tx: Db, userIds: string[], saverId: string, client: DcNoticeClient): Promise<string[]> => {
  const ids = [...new Set(userIds)];
  if (!ids.length) return [];
  const viewers = await loadDcViewers(tx, ids);
  const need = ids.filter((id) => {
    const v = viewers.get(id);
    return v && v.roles.live && !v.roles.superAdmin && !v.access.useChats;
  });
  if (!need.length) return [];
  const people = await tx.user.findMany({
    where: { id: { in: [...need, saverId] } },
    select: { id: true, fullName: true },
  });
  const nameOf = new Map(people.map((p) => [p.id, p.fullName]));
  for (const userId of need) {
    const before = viewers.get(userId)!.access;
    const after = { ...before, useChats: true };
    await tx.dcAccess.upsert({
      where: { userId },
      create: { userId, ...after, updatedById: saverId },
      update: { useChats: true, updatedById: saverId },
    });
    await tx.dcAuditLog.create({
      data: {
        clientId: client.id,
        actorId: saverId,
        action: 'ACCESS_CHANGED',
        changes: {
          userId,
          before,
          after,
          reason: 'ADDED_TO_CHAT',
          summary: `Direct Clients access given to ${nameOf.get(userId) ?? 'someone'} by ${nameOf.get(saverId) ?? 'someone'} (added to the chat with ${
            client.name
          })`,
        },
      },
    });
  }
  return need;
};
