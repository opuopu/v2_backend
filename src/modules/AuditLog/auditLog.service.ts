import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { canReadAuditLog } from '../../authz/rules';
import type { Actor } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import { safeUserSelect, toSafeUser } from '../../lib/safeUser';
import type { ListAuditQuery } from './auditLog.validation';

/** Newest first. Read only: nothing in this module writes, changes or deletes a log row. */
export const listAuditLog = async (actor: Actor, query: ListAuditQuery) => {
  if (!canReadAuditLog(actor)) throw new AppError(403, 'You are not allowed to do this');

  const where: Prisma.AuditLogWhereInput = {
    ...(query.entity ? { entity: query.entity } : {}),
    ...(query.entityId ? { entityId: query.entityId } : {}),
    ...(query.actorId ? { actorId: query.actorId } : {}),
    ...(query.cursor ? { id: { lt: BigInt(query.cursor) } } : {}),
  };

  // One extra row tells whether another page exists.
  const rows = await prisma.auditLog.findMany({
    where,
    orderBy: { id: 'desc' },
    take: query.limit + 1,
    select: {
      id: true,
      entity: true,
      entityId: true,
      action: true,
      changes: true,
      meta: true,
      createdAt: true,
      actor: { select: safeUserSelect },
    },
  });

  const page = rows.slice(0, query.limit);
  const data = page.map((r) => ({
    id: r.id,
    entity: r.entity,
    entityId: r.entityId,
    action: r.action,
    changes: r.changes,
    meta: r.meta,
    createdAt: r.createdAt,
    actor: r.actor ? toSafeUser(r.actor) : null,
  }));
  const nextCursor = rows.length > query.limit ? String(page[page.length - 1].id) : null;
  return { data, nextCursor, limit: query.limit };
};
