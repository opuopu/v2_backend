import type { Prisma } from '../../../generated/prisma/client';

// ADR 0144: a client can have several Ops Managers, Operation teams and Sales teams (dc_client_* tables). The single
// columns on dc_clients keep the first of each, so every older reader works unchanged.

type Db = Pick<Prisma.TransactionClient, 'dcClientOpsManager' | 'dcClientTeam' | 'dcClientSalesTeam' | 'directClient'>;

export type DcLinks = {
  managers: string[];
  opsTeams: string[];
  salesTeams: string[];
};

/** The link rows a DcClientInput may carry (from `dcClientLinksInclude`). */
export type DcLinkRows = {
  opsManagerId: string | null;
  teamId: string | null;
  salesTeamId: string | null;
  opsManagerLinks?: { userId: string }[];
  teamLinks?: { teamId: string }[];
  salesTeamLinks?: { teamId: string }[];
};

export const dcClientLinksInclude = {
  opsManagerLinks: {
    select: { userId: true },
    orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
  },
  teamLinks: {
    select: { teamId: true },
    orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
  },
  salesTeamLinks: {
    select: { teamId: true },
    orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
  },
} satisfies Prisma.DirectClientInclude;

const pick = (rows: string[] | undefined, single: string | null): string[] => {
  const list = rows && rows.length ? [...rows] : [];
  if (single && !list.includes(single)) list.unshift(single);
  return list;
};

/** Every chosen id of each kind. Without link rows (or with a single column the rows miss) the single column counts. */
export const linksOf = (c: DcLinkRows): DcLinks => ({
  managers: pick(c.opsManagerLinks?.map((r) => r.userId), c.opsManagerId),
  opsTeams: pick(c.teamLinks?.map((r) => r.teamId), c.teamId),
  salesTeams: pick(c.salesTeamLinks?.map((r) => r.teamId), c.salesTeamId),
});

export const loadLinks = async (db: Db, clientId: string): Promise<DcLinks> => {
  const c = await db.directClient.findUniqueOrThrow({
    where: { id: clientId },
    select: {
      opsManagerId: true,
      teamId: true,
      salesTeamId: true,
      ...dcClientLinksInclude,
    },
  });
  return linksOf(c);
};

/** Replaces the link rows of the given kinds (order = position). The caller keeps the single columns in step. */
export const writeLinks = async (tx: Db, clientId: string, links: Partial<DcLinks>): Promise<void> => {
  if (links.managers) {
    await tx.dcClientOpsManager.deleteMany({ where: { clientId } });
    if (links.managers.length)
      await tx.dcClientOpsManager.createMany({
        data: links.managers.map((userId, position) => ({
          clientId,
          userId,
          position,
        })),
      });
  }
  if (links.opsTeams) {
    await tx.dcClientTeam.deleteMany({ where: { clientId } });
    if (links.opsTeams.length)
      await tx.dcClientTeam.createMany({
        data: links.opsTeams.map((teamId, position) => ({
          clientId,
          teamId,
          position,
        })),
      });
  }
  if (links.salesTeams) {
    await tx.dcClientSalesTeam.deleteMany({ where: { clientId } });
    if (links.salesTeams.length)
      await tx.dcClientSalesTeam.createMany({
        data: links.salesTeams.map((teamId, position) => ({
          clientId,
          teamId,
          position,
        })),
      });
  }
};
