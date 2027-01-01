import type { Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import { departmentKindOf, isSuperAdmin } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { currentTabOrderWhere, listBaseWhere, OPEN_PROJECT_WHERE, projectDueWhere, projectWaitingWhere } from '../Project/project.service';
import { salesWaitingFor } from '../Shift/shiftCover.service';
import { extraTeamWhere } from './work.access';
import { teamOrderWhere } from './work.desk';
import { filterQuerySchema } from './work.validation';

// ADR 0098: the Super Admin's dashboard (GET /work/admin-dashboard). Read-only, from the database the KAM sync fills.
//
//  Every figure is the size of the list it opens, with the same team filters:
//    running, delivered      Projects, status=open / status=DELIVERED (current KAM tab)
//    late, atRisk            Projects, due=late / due=soon (open projects, by the sheet deadline)
//    waitingOnOps / OnSales  Projects, waiting=ops / waiting=sales (ADR 0070: the project thread is the ticket)
//    openIssues              Issues, filter=open
//    qcWaiting               the Operation Desk's QC list
//    needsSomeone            Live profiles: free profiles with a reply waiting
//  A project has one main Operation team and, through its profile, one Sales team. ADR 0142: it also counts in the row
//  of each extra Operation team of the project (the Operation filter matches an extra team too), but once in the
//  totals. QC waiting stays with the order's own team, as on the Manager's dashboard. The Operation and Sales filters
//  are joined with AND and narrow both tables.

export const NOT_ADMIN = 'Only Super Admin can see this dashboard.';
const ISSUE_OPEN = ['OPEN', 'WIP', 'DISPUTE'] as const;

const zero = () => ({ running: 0, delivered: 0, late: 0, atRisk: 0, openIssues: 0, waitingOnOps: 0, waitingOnSales: 0, qcWaiting: 0, needsSomeone: 0 });
export type AdminCounts = ReturnType<typeof zero>;
export type AdminRow = AdminCounts & { teamId: string; teamName: string; parentId: string | null; parentName: string | null };
export type AdminDashboard = {
  /** First day of the current KAM tab's month, and when it last synced. */
  month: string | null;
  lastSyncAt: Date | null;
  totals: AdminCounts;
  operation: AdminRow[];
  sales: AdminRow[];
  /** Running projects that no Operation team, or no Sales team, has yet. They are in the totals but in no row. */
  noOperationTeam: number;
  noSalesTeam: number;
};

export const adminDashboard = async (actor: Actor, tree: OrgTree, f: { opsTeamIds?: string[]; salesTeamIds?: string[] } = {}, now: Date = new Date()): Promise<AdminDashboard> => {
  if (!isSuperAdmin(actor)) throw new AppError(403, NOT_ADMIN);
  const ofTeams: Prisma.ProjectWhereInput = {
    AND: [f.opsTeamIds?.length ? { OR: [{ teamId: { in: f.opsTeamIds } }, extraTeamWhere(f.opsTeamIds)] } : {}, f.salesTeamIds?.length ? { profile: { salesTeamId: { in: f.salesTeamIds } } } : {}],
  };
  const teams = [...tree.values()].filter((n) => n.type === 'TEAM' && n.isActive);
  const opsIds = teams.filter((n) => departmentKindOf(tree, n.id) === 'OPERATION' && (!f.opsTeamIds?.length || f.opsTeamIds.includes(n.id))).map((n) => n.id);
  const salesIds = teams.filter((n) => departmentKindOf(tree, n.id) === 'SALES' && (!f.salesTeamIds?.length || f.salesTeamIds.includes(n.id))).map((n) => n.id);

  const sides = { teamId: true, profile: { select: { salesTeamId: true } }, extraTeams: { select: { teamId: true } } } as const;
  const inList = (...where: Prisma.ProjectWhereInput[]) => prisma.project.findMany({ where: { AND: [listBaseWhere(), ofTeams, ...where] }, select: sides });
  const [source, names, running, delivered, late, atRisk, onOps, onSales, issues, qc, free] = await Promise.all([
    prisma.sheetSource.findFirst({ where: { isCurrent: true }, select: { month: true, lastSyncAt: true } }),
    prisma.orgUnit.findMany({ where: { id: { in: [...opsIds, ...salesIds] } }, select: { id: true, name: true, parent: { select: { id: true, name: true, type: true } } }, orderBy: { name: 'asc' } }),
    inList(OPEN_PROJECT_WHERE),
    inList({ status: 'DELIVERED' }),
    inList(projectDueWhere('late', now)),
    inList(projectDueWhere('soon', now)),
    inList(projectWaitingWhere('ops')),
    inList(projectWaitingWhere('sales')),
    prisma.issueEntry.findMany({ where: { status: { in: [...ISSUE_OPEN] }, project: ofTeams, projectId: { not: null } }, select: { project: { select: sides } } }),
    prisma.order.findMany({
      where: {
        opsStage: 'QC',
        ...teamOrderWhere(opsIds),
        // ADR 0147: only orders of the Current KAM tab (or made in the portal).
        AND: [currentTabOrderWhere()],
        ...(f.salesTeamIds?.length ? { project: { profile: { salesTeamId: { in: f.salesTeamIds } } } } : {}),
      },
      select: { deliveredByTeamId: true, project: { select: sides } },
    }),
    prisma.profile.findMany({ where: { isActive: true, salesTeamId: { in: salesIds }, holds: { none: { endedAt: null } } }, select: { id: true, salesTeamId: true } }),
  ]);
  const waiting = await salesWaitingFor(free.map((p) => p.id));

  const totals = zero();
  const counts = new Map<string, AdminCounts>([...opsIds, ...salesIds].map((id) => [id, zero()]));
  const add = (key: keyof AdminCounts, ...teamIds: (string | null | undefined)[]) => {
    totals[key] += 1;
    // A team counts the project once, also when it is listed twice.
    for (const id of new Set(teamIds)) {
      const c = id ? counts.get(id) : undefined;
      if (c) c[key] += 1;
    }
  };
  const lists: [keyof AdminCounts, typeof running][] = [['running', running], ['delivered', delivered], ['late', late], ['atRisk', atRisk], ['waitingOnOps', onOps], ['waitingOnSales', onSales]];
  const extraOf = (p: { teamId: string | null; extraTeams?: { teamId: string }[] } | null | undefined): string[] => (p?.teamId ? (p.extraTeams ?? []).map((t) => t.teamId) : []);
  for (const [key, rows] of lists) for (const p of rows) add(key, p.teamId, ...extraOf(p), p.profile?.salesTeamId);
  for (const i of issues) add('openIssues', i.project?.teamId, ...extraOf(i.project), i.project?.profile?.salesTeamId);
  for (const o of qc) add('qcWaiting', o.deliveredByTeamId ?? o.project.teamId, o.project.profile?.salesTeamId);
  for (const p of free) if ((waiting.get(p.id)?.waiting ?? 0) > 0) add('needsSomeone', p.salesTeamId);

  const rowOf = (id: string): AdminRow => {
    const u = names.find((n) => n.id === id);
    const line = u?.parent?.type === 'SERVICE_LINE' ? u.parent : null;
    return { teamId: id, teamName: u?.name ?? '', parentId: line?.id ?? null, parentName: line?.name ?? null, ...counts.get(id)! };
  };
  const byName = (a: AdminRow, b: AdminRow) => a.teamName.localeCompare(b.teamName);
  return {
    month: source ? source.month.toISOString().slice(0, 10) : null,
    lastSyncAt: source?.lastSyncAt ?? null,
    totals,
    operation: opsIds.map(rowOf).sort(byName),
    sales: salesIds.map(rowOf).sort(byName),
    noOperationTeam: running.filter((p) => !p.teamId).length,
    noSalesTeam: running.filter((p) => !p.profile?.salesTeamId).length,
  };
};

const querySchema = filterQuerySchema.pick({ opsTeamIds: true, salesTeamIds: true });
export type AdminDashboardQuery = z.infer<typeof querySchema>;

/** GET /work/admin-dashboard */
export const adminDashboardHandler = catchAsync(async (req: Request, res) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  const data = await adminDashboard(req.actor, req.orgTree, querySchema.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'Dashboard retrieved', data });
});
