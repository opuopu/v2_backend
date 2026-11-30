import AppError from '../../errors/AppError';
import { canRegisterSheetTab } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { readSheetTab } from '../../lib/google/readTab';
import { prisma } from '../../lib/prisma';
import { runOlderSync, type SyncDeps } from '../Sync/kam.sync';
import { buildMeta, getPagination, type PaginationInput } from '../../utils/pagination';
import { spreadsheetIdFrom, type CreateSheetSourceInput } from './sheetSource.validation';

const FORBIDDEN = 'You are not allowed to do this';

const select = {
  id: true,
  month: true,
  spreadsheetId: true,
  tabName: true,
  isCurrent: true,
  lastSyncAt: true,
  lastError: true,
  createdAt: true,
  createdBy: { select: { id: true, employeeId: true, fullName: true } },
} as const;

const requireRegistrar = (actor: Actor, tree: OrgTree): void => {
  if (!canRegisterSheetTab(actor, tree)) throw new AppError(403, FORBIDDEN);
};

export const listSheetSources = async (actor: Actor, tree: OrgTree, input: PaginationInput) => {
  requireRegistrar(actor, tree);
  const { page, limit, skip, take } = getPagination(input);
  const [rows, total] = await Promise.all([
    prisma.sheetSource.findMany({ select, orderBy: [{ month: 'desc' }], skip, take }),
    prisma.sheetSource.count(),
  ]);
  return { data: rows, meta: buildMeta(page, limit, total) };
};

// Registering a month makes it the current source and ends the previous one.
export const registerSheetSource = async (actor: Actor, tree: OrgTree, input: CreateSheetSourceInput) => {
  requireRegistrar(actor, tree);
  const month = new Date(`${input.month}-01T00:00:00.000Z`);

  return prisma.$transaction(async (tx) => {
    // The same spreadsheet is used every month and only the tab changes, so with no link the newest
    // registered spreadsheet is used again.
    const typed = input.sheetLink ? spreadsheetIdFrom(input.sheetLink) : null;
    const latest = typed ? null : await tx.sheetSource.findFirst({ orderBy: { month: 'desc' }, select: { spreadsheetId: true } });
    const spreadsheetId = typed ?? latest?.spreadsheetId;
    if (!spreadsheetId) throw new AppError(400, 'Paste the Google Sheets link for the first month');
    const existing = await tx.sheetSource.findUnique({ where: { month }, select: { id: true } });
    if (existing) throw new AppError(409, 'A sheet is already registered for this month');
    const previous = await tx.sheetSource.findFirst({ where: { isCurrent: true }, select: { id: true } });
    await tx.sheetSource.updateMany({ where: { isCurrent: true }, data: { isCurrent: false } });
    const row = await tx.sheetSource.create({
      data: { month, spreadsheetId, tabName: input.tabName, isCurrent: true, createdById: actor.id },
      select,
    });
    await writeAudit(tx, {
      entity: 'SHEET_SOURCE',
      entityId: row.id,
      action: 'CREATE',
      actorId: actor.id,
      changes: { month: input.month, tabName: input.tabName },
      meta: { previousCurrentId: previous?.id ?? null },
    });
    return row;
  });
};

const monthKey = (d: Date) => d.toISOString().slice(0, 7);

/**
 * Registers a tab for an earlier month (ADR 0027) without changing which tab is current. It is synced
 * once, on request, with syncOlderSheetSource.
 */
export const registerOlderSheetSource = async (actor: Actor, tree: OrgTree, input: CreateSheetSourceInput) => {
  requireRegistrar(actor, tree);
  const month = new Date(`${input.month}-01T00:00:00.000Z`);

  return prisma.$transaction(async (tx) => {
    const current = await tx.sheetSource.findFirst({ where: { isCurrent: true }, select: { month: true } });
    if (current && monthKey(month) >= monthKey(current.month)) {
      throw new AppError(400, 'An older tab must be for a month before the current one');
    }
    const typed = input.sheetLink ? spreadsheetIdFrom(input.sheetLink) : null;
    const latest = typed ? null : await tx.sheetSource.findFirst({ orderBy: { month: 'desc' }, select: { spreadsheetId: true } });
    const spreadsheetId = typed ?? latest?.spreadsheetId;
    if (!spreadsheetId) throw new AppError(400, 'Paste the Google Sheets link for the first month');
    const existing = await tx.sheetSource.findUnique({ where: { month }, select: { id: true } });
    if (existing) throw new AppError(409, 'A sheet is already registered for this month');
    const row = await tx.sheetSource.create({
      data: { month, spreadsheetId, tabName: input.tabName, isCurrent: false, createdById: actor.id },
      select,
    });
    await writeAudit(tx, {
      entity: 'SHEET_SOURCE',
      entityId: row.id,
      action: 'CREATE',
      actorId: actor.id,
      changes: { month: input.month, tabName: input.tabName },
      meta: { older: true },
    });
    return row;
  });
};

/** Reads one registered older tab into the database now. Safe to repeat: known orders are not added twice. */
export const syncOlderSheetSource = async (
  actor: Actor,
  tree: OrgTree,
  id: string,
  deps: SyncDeps = { readTab: readSheetTab },
) => {
  requireRegistrar(actor, tree);
  const source = await prisma.sheetSource.findUnique({ where: { id }, select: { id: true, isCurrent: true } });
  if (!source) throw new AppError(404, 'Sheet not found');
  if (source.isCurrent) throw new AppError(409, 'This is the current tab; it syncs on its own');
  const out = await runOlderSync(id, deps);
  if (out.status === 'failed') throw new AppError(502, out.message);
  if (out.status === 'no-source') throw new AppError(404, 'Sheet not found');
  return { written: out.created + out.filled, unchanged: 0, issues: out.errors };
};
