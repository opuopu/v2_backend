import type { Prisma } from '../../generated/prisma/client';
import { ancestorsOf } from '../authz/rules';
import type { OrgTree } from '../authz/types';

/**
 * Active people on the Operation side of an update (ADR 0026): everyone in its team, plus the Heads and
 * Deputies above it (Leader of a line, Manager, department Head). With no team, the Heads above its line.
 */
export const operationSideIds = async (
  tx: Prisma.TransactionClient,
  tree: OrgTree,
  units: { teamId: string | null; serviceLineId: string | null },
): Promise<string[]> => {
  const anchor = units.teamId ?? units.serviceLineId;
  if (!anchor || !tree.has(anchor)) return [];
  const above = ancestorsOf(tree, anchor)
    .map((u) => u.id)
    .filter((id) => id !== units.teamId);
  const rows = await tx.membership.findMany({
    where: {
      OR: [
        ...(units.teamId ? [{ unitId: units.teamId }] : []),
        ...(above.length ? [{ unitId: { in: above }, position: { in: ['HEAD' as const, 'DEPUTY' as const] } }] : []),
      ],
      user: { accountStatus: 'ACTIVE', deletedAt: null },
    },
    select: { userId: true },
  });
  return [...new Set(rows.map((r) => r.userId))];
};
