import { Prisma } from '../../generated/prisma/client';

export type AuditEntry = {
  entity: Prisma.AuditLogUncheckedCreateInput['entity'];
  entityId: string;
  action: Prisma.AuditLogUncheckedCreateInput['action'];
  actorId?: string | null;
  changes?: Prisma.InputJsonValue;
  meta?: Prisma.InputJsonValue;
};

// Takes the open transaction so the log row commits or rolls back with the change it records.
export const writeAudit = (tx: Prisma.TransactionClient, entry: AuditEntry) =>
  tx.auditLog.create({
    data: {
      entity: entry.entity,
      entityId: entry.entityId,
      action: entry.action,
      actorId: entry.actorId ?? null,
      changes: entry.changes,
      meta: entry.meta,
    },
    select: { id: true },
  });
