import type { Prisma } from '../../../generated/prisma/client';
import config from '../../config';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { deleteObject } from '../../lib/storage';

// ADR 0104: a BDT order leaves the portal some days after delivery (BDT_RETENTION_DAYS, 30), with its messages, files and notifications: the talk
// with the client stays on the marketplace. What stays is the audit line of who added it (GET /work/bdt/log).
// Only orders added in the portal by BDT are ever picked: their key starts with "bdt|" and they have no sheet source.

const PER_RUN = 200;
const DAY = 86_400_000;
type Opts = { projectIds?: string[]; remove?: (key: string) => Promise<void> };

/** Orders added in the portal by BDT, and nothing else. */
export const bdtProject = { projectKey: { startsWith: 'bdt|' }, origin: 'PORTAL', sourceId: null } as const;
const deliveredBdt = { ...bdtProject, status: 'DELIVERED' } as const;

/** Delivered BDT orders whose last Sent is past those days. */
export const deliveredBdtDue = async (now: Date, only?: string[]): Promise<{ id: string; deliveredAt: Date }[]> => {
  const before = new Date(now.getTime() - config.retention_days.bdt * DAY);
  const sent = { type: 'TURN_CLEARED', meta: { path: ['how'], equals: 'SENT_TO_CLIENT' } } as const;
  const rows = await prisma.project.findMany({
    where: { ...deliveredBdt, ...(only ? { id: { in: only } } : {}), workEvents: { some: sent, none: { ...sent, createdAt: { gt: before } } } },
    orderBy: { createdAt: 'asc' },
    take: PER_RUN,
    select: { id: true, workEvents: { where: sent, orderBy: { createdAt: 'desc' }, take: 1, select: { createdAt: true } } },
  });
  return rows.map((r) => ({ id: r.id, deliveredAt: r.workEvents[0].createdAt }));
};

/** Every stored file of the order: messages, proofs of Sent, order files. */
export const filesOf = async (projectId: string): Promise<string[]> => {
  const [messages, proofs, files] = await Promise.all([
    prisma.workItemAttachment.findMany({ where: { item: { projectId }, removedAt: null }, select: { key: true } }),
    prisma.workEvent.findMany({ where: { projectId, meta: { path: ['proof', 'key'], string_starts_with: 'SENT_PROOF/' } }, select: { meta: true } }),
    prisma.orderFile.findMany({ where: { key: { not: null }, order: { projectId } }, select: { key: true } }),
  ]);
  return [...messages.map((f) => f.key), ...proofs.map((e) => (e.meta as { proof: { key: string } }).proof.key), ...files.flatMap((f) => (f.key ? [f.key] : []))];
};

/** The project and all that hangs on it: messages, events, reads, orders and the rest go with it. `where` is checked here. */
export const deleteProjectRows = async (tx: Prisma.TransactionClient, id: string, where: Omit<Prisma.ProjectWhereInput, 'id' | 'orderNumber'>): Promise<void> => {
  await tx.notification.deleteMany({ where: { projectId: id } });
  await tx.aiQuestion.deleteMany({ where: { projectId: id } });
  await tx.aiResult.deleteMany({ where: { projectId: id } });
  await tx.project.delete({ where: { ...where, id } });
};

/**
 * Deletes the project with everything in it. The files go first: if one fails the order stays and it can be tried again.
 * `where` is checked again at the delete itself, and `log` writes the audit line in the same transaction.
 */
export const removeBdtProject = async (
  id: string,
  where: Omit<Prisma.ProjectWhereInput, 'id' | 'orderNumber'>,
  log: (tx: Prisma.TransactionClient) => Promise<unknown>,
  remove: (key: string) => Promise<void> = deleteObject,
): Promise<void> => {
  for (const key of await filesOf(id)) await remove(key);
  await prisma.$transaction(async (tx) => {
    await deleteProjectRows(tx, id, where);
    await log(tx);
  });
};

export const removeDeliveredBdt = async (now: Date = new Date(), opts: Opts = {}): Promise<{ removed: number; failed: number }> => {
  let removed = 0;
  let failed = 0;
  for (const p of await deliveredBdtDue(now, opts.projectIds)) {
    try {
      await removeBdtProject(p.id, deliveredBdt, (tx) => writeAudit(tx, { entity: 'PROJECT', entityId: p.id, action: 'PURGE', meta: { bdt: true, deliveredAt: p.deliveredAt.toISOString() } }), opts.remove);
      removed++;
    } catch (err) {
      failed++;
      console.error('Removing a delivered BDT order failed', p.id, (err as Error).message);
    }
  }
  return { removed, failed };
};
