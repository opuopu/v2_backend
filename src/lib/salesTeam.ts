import type { Prisma } from '../../generated/prisma/client';

/** Active people in the sales team that holds the profile (ADR 0025). A profile with no team gives nobody. */
export const salesTeamMemberIds = async (tx: Prisma.TransactionClient, profileId: string): Promise<string[]> => {
  const rows = await tx.membership.findMany({
    where: {
      unit: { salesProfiles: { some: { id: profileId } } },
      user: { accountStatus: 'ACTIVE', deletedAt: null },
    },
    select: { userId: true },
  });
  return [...new Set(rows.map((r) => r.userId))];
};
