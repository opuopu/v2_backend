import type { Prisma } from '../../../generated/prisma/client';
import { canSeeIssue } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import { dhakaDayRange } from '../../utils/dayRange';
import { buildMeta } from '../../utils/pagination';
import { visibleWhere } from '../Project/project.service';
import { extraTeamWhere, leadsOperation, projectWhere, workScope } from '../Work/work.access';
import { issueSelect, present } from './issue.service';
import type { IssueFilters, ListIssuesInput } from './issue.validation';
import { searchTerm } from '../../utils/searchTerm';

export const ACTIVE = ['OPEN', 'WIP', 'DISPUTE'] as const;

/**
 * The issues the actor may see, as a database filter. It uses the same rules as a single issue:
 * linked issues follow `canSeeProjectIssue` (today the same set as the project filter), unlinked ones
 * follow `canSeeIssue`. The My Work inbox uses it too.
 */
export const visible = (actor: Actor, tree: OrgTree): Prisma.IssueEntryWhereInput => {
  const noProject = { teamId: null, project: null };
  // People who see every unlinked issue (Super Admin, Viewer, Sales Head) pass with no service line at all.
  const seesAllUnlinked = canSeeIssue(actor, tree, { ...noProject, serviceLineId: null }, '');
  const managedLines = [...tree.values()]
    .filter((n) => n.type === 'SERVICE_LINE' && canSeeIssue(actor, tree, { ...noProject, serviceLineId: n.id }, ''))
    .map((n) => n.id);
  const scope = workScope(actor, tree);
  const memberTeams = [...scope.opsMemberTeams];
  // ADR 0102 §16: on a team where the person is a plain member (main or extra team), only the projects assigned to them.
  const ofProject: Prisma.ProjectWhereInput = memberTeams.length
    ? { AND: [visibleWhere(actor, tree), { OR: [{ teamId: null }, { teamId: { notIn: memberTeams }, extraTeams: { none: { teamId: { in: memberTeams } } } }, projectWhere(scope)] }] }
    : visibleWhere(actor, tree);
  // ADR 0142 follow-up: the Leader of an extra Operation team (or the Manager above it) sees the project's issues.
  const ledOps = [...scope.opsTeams].filter((t) => leadsOperation(scope, t));

  return {
    OR: [
      { projectId: { not: null }, project: ofProject },
      ...(ledOps.length > 0 ? [{ projectId: { not: null }, offPortal: false, project: extraTeamWhere(ledOps) }] : []),
      seesAllUnlinked
        ? { projectId: null }
        : { projectId: null, OR: [{ createdById: actor.id }, { serviceLineId: { in: managedLines } }] },
    ],
  };
};

const where = (actor: Actor, tree: OrgTree, f: IssueFilters): Prisma.IssueEntryWhereInput => ({
  AND: [
    visible(actor, tree),
    f.status ? { status: f.status } : {},
    f.riskLevel ? { riskLevel: f.riskLevel } : {},
    f.serviceLineId ? { serviceLineId: f.serviceLineId } : {},
    f.teamId ? { teamId: f.teamId } : {},
    // Only narrows: it sits beside `visible`, so another Sales team's id gives an empty list.
    f.salesTeamId ? { project: { profile: { salesTeamId: f.salesTeamId } } } : {},
    f.projectId ? { projectId: f.projectId } : {},
    f.from || f.to ? { createdAt: dhakaDayRange(f.from, f.to) } : {},
    searchTerm(f.search)
      ? {
          OR: [
            { orderNumber: { contains: searchTerm(f.search), mode: 'insensitive' } },
            { clientName: { contains: searchTerm(f.search), mode: 'insensitive' } },
            { profileName: { contains: searchTerm(f.search), mode: 'insensitive' } },
            { summary: { contains: searchTerm(f.search), mode: 'insensitive' } },
          ],
        }
      : {},
  ],
});

export const listIssues = async (actor: Actor, tree: OrgTree, input: ListIssuesInput) => {
  const filter = where(actor, tree, input);
  const skip = (input.page - 1) * input.limit;
  const [rows, total] = await Promise.all([
    prisma.issueEntry.findMany({
      where: filter,
      select: issueSelect,
      // The id keeps rows with equal values in a steady order between pages.
      orderBy: [{ [input.sort]: input.dir } as Prisma.IssueEntryOrderByWithRelationInput, { id: 'asc' }],
      skip,
      take: input.limit,
    }),
    prisma.issueEntry.count({ where: filter }),
  ]);
  return { data: rows.map((r) => present(actor, tree, r)), meta: buildMeta(input.page, input.limit, total) };
};

/**
 * The bar above the grid (ISS-08): all issues, active issues, and the value at risk. A project's value
 * counts once however many active issues it has. Same visibility and filters as the list, except status.
 */
export const summarizeIssues = async (actor: Actor, tree: OrgTree, input: IssueFilters) => {
  const base = where(actor, tree, { ...input, status: undefined });
  const [total, active] = await Promise.all([
    prisma.issueEntry.count({ where: base }),
    prisma.issueEntry.findMany({
      where: { AND: [base, { status: { in: [...ACTIVE] } }] },
      select: { projectId: true, valueCents: true },
    }),
  ]);
  const projects = new Map<string, bigint>();
  let unlinked = BigInt(0);
  for (const i of active) {
    if (i.projectId) projects.set(i.projectId, i.valueCents ?? BigInt(0));
    else unlinked += i.valueCents ?? BigInt(0);
  }
  const valueAtRiskCents = [...projects.values()].reduce((sum, v) => sum + v, unlinked);
  return { total, active: active.length, valueAtRiskCents };
};
