import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { deleteObject } from '../../lib/storage';

// ADR 0104: a BDT order leaves the portal 30 days after delivery, with its messages, files and notifications: the talk
// with the client stays on the marketplace. What stays is the audit line of who added it (GET /work/bdt/log).
// Only orders added in the portal by BDT are ever picked: their key starts with "bdt|" and they have no sheet source.

export const BDT_ORDER_DAYS = 30;
const PER_RUN = 200;
const DAY = 86_400_000;
type Opts = { projectIds?: string[]; remove?: (key: string) => Promise<void> };

const deliveredBdt = { projectKey: { startsWith: 'bdt|' }, origin: 'PORTAL', sourceId: null, status: 'DELIVERED' } as const;

/** Delivered BDT orders whose last Sent is 30 days old or more. */
export const deliveredBdtDue = async (now: Date, only?: string[]): Promise<{ id: string; deliveredAt: Date }[]> => {
  const before = new Date(now.getTime() - BDT_ORDER_DAYS * DAY);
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
const filesOf = async (projectId: string): Promise<string[]> => {
  const [messages, proofs, files] = await Promise.all([
    prisma.workItemAttachment.findMany({ where: { item: { projectId }, removedAt: null }, select: { key: true } }),
    prisma.workEvent.findMany({ where: { projectId, meta: { path: ['proof', 'key'], string_starts_with: 'SENT_PROOF/' } }, select: { meta: true } }),
    prisma.orderFile.findMany({ where: { key: { not: null }, order: { projectId } }, select: { key: true } }),
  ]);
  return [...messages.map((f) => f.key), ...proofs.map((e) => (e.meta as { proof: { key: string } }).proof.key), ...files.flatMap((f) => (f.key ? [f.key] : []))];
};

export const removeDeliveredBdt = async (now: Date = new Date(), opts: Opts = {}): Promise<{ removed: number; failed: number }> => {
  const remove = opts.remove ?? deleteObject;
  let removed = 0;
  let failed = 0;
  for (const p of await deliveredBdtDue(now, opts.projectIds)) {
    try {
      // The files first: if one fails the order stays, and the next night tries again.
      for (const key of await filesOf(p.id)) await remove(key);
      await prisma.$transaction(async (tx) => {
        await tx.notification.deleteMany({ where: { projectId: p.id } });
        await tx.aiQuestion.deleteMany({ where: { projectId: p.id } });
        await tx.aiResult.deleteMany({ where: { projectId: p.id } });
        // Messages, events, reads, the order and the rest go with the project.
        await tx.project.delete({ where: { id: p.id, ...deliveredBdt } });
        await writeAudit(tx, { entity: 'PROJECT', entityId: p.id, action: 'PURGE', meta: { bdt: true, deliveredAt: p.deliveredAt.toISOString() } });
      });
      removed++;
    } catch (err) {
      failed++;
      console.error('Removing a delivered BDT order failed', p.id, (err as Error).message);
    }
  }
  return { removed, failed };
};
