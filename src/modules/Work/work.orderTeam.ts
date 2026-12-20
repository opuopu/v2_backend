import type { Prisma } from '../../../generated/prisma/client';

// The Operation team of one order: its Delivered By team, else the project's team. An order whose Delivered By names
// a team the portal does not have has no team: it waits under "Needs a team" and never passes to the project's team,
// which may be the team of another order of the same client.

type OrderTeam = { deliveredByTeamId: string | null; deliveredBy: string | null; project: { teamId: string | null } };

/** The order has no team of its own and names none, so the project's team counts. */
export const USES_PROJECT_TEAM = { deliveredByTeamId: null, deliveredBy: null } as const satisfies Prisma.OrderWhereInput;

/** Delivered By names a team the portal does not have. */
export const namesUnknownTeam = (o: { deliveredByTeamId: string | null; deliveredBy?: string | null }): boolean => !o.deliveredByTeamId && !!o.deliveredBy;

export const orderTeamId = (o: OrderTeam): string | null => o.deliveredByTeamId ?? (namesUnknownTeam(o) ? null : (o.project.teamId ?? null));

export const teamOrderWhere = (teams: string[]): Prisma.OrderWhereInput => ({
  OR: [{ deliveredByTeamId: { in: teams } }, { ...USES_PROJECT_TEAM, project: { teamId: { in: teams } } }],
});
