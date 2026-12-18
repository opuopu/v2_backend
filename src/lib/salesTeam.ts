import type { Prisma } from '../../generated/prisma/client';

/**
 * Who is told about the profile on the Sales side: the active Leaders of its sales team (ADR 0025) and the member who
 * holds it now. ADR 0102 §8: a member who does not hold it never gets its name. A profile with no team gives nobody.
 */
export const salesSideIds = async (tx: Prisma.TransactionClient, profileId: string): Promise<string[]> => {
  const rows = await tx.membership.findMany({
    where: {
      unit: { salesProfiles: { some: { id: profileId } } },
      user: { accountStatus: 'ACTIVE', deletedAt: null },
      OR: [{ position: { not: 'MEMBER' } }, { user: { profileHolds: { some: { profileId, endedAt: null } } } }],
    },
    select: { userId: true },
  });
  return [...new Set(rows.map((r) => r.userId))];
};
