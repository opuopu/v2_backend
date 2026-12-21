import type { Prisma } from '../../../generated/prisma/client';
import { departmentKindOf } from '../../authz/rules';
import type { OrgTree } from '../../authz/types';

// ADR 0106: which service line an order without a team waits for. The service lines of the portal carry the same names
// as the Category of the KAM sheet ("App Development", "CMS", "DM"), so the name alone tells whose Managers see the
// order until it has a team. A category with no service line of that name is open to every Operation Manager, so no
// order is ever hidden from everyone.

const same = (s: string) => s.trim().toLowerCase();

const opsLines = (tree: OrgTree) => [...tree.values()].filter((u) => u.type === 'SERVICE_LINE' && u.isActive && departmentKindOf(tree, u.id) === 'OPERATION');

/** The active Operation service lines named as this category; none when there is no such line. */
export const linesOfCategory = (tree: OrgTree, category: string | null): string[] =>
  category?.trim() ? opsLines(tree).filter((u) => same(u.name ?? '') === same(category)).map((u) => u.id) : [];

/** The categories of other lines only: a Manager of `mine` never sees their orders without a team. */
export const foreignCategories = (tree: OrgTree, mine: ReadonlySet<string>): string[] => {
  const lines = opsLines(tree);
  const own = new Set(lines.filter((u) => mine.has(u.id)).map((u) => same(u.name ?? '')));
  return [...new Set(lines.map((u) => same(u.name ?? '')))].filter((name) => name && !own.has(name));
};

/** Projects without a team that a Manager of these lines reaches. */
export const noTeamWhere = (foreign: readonly string[]): Prisma.ProjectWhereInput => ({
  teamId: null,
  ...(foreign.length ? { OR: [{ category: null }, { category: { notIn: [...foreign], mode: 'insensitive' } }] } : {}),
});
