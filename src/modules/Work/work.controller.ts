import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import { dhakaDayRange } from '../../utils/dayRange';
import sendResponse from '../../utils/sendResponse';
import * as A from './work.actions';
import { SIDE_LABEL } from './work.access';
import * as E from './work.extras';
import * as S from './work.service';
import * as T from './work.team';
import * as M from './work.maintenance';
import * as H from './work.history';
import * as KI from './work.kamImport';
import { kamFill, kamFillNoTeam } from './work.kamFill';
import { MARKED, markMaintenance } from './work.markMaintenance';
import './work.files';
import {
  filterQuerySchema,
  idSchema,
  issueListQuerySchema,
  issueRaiseSchema,
  meetingChangeSchema,
  meetingCreateSchema,
  meetingListQuerySchema,
  listQuerySchema, postBodySchema, historyQuerySchema, changesQuerySchema, logQuerySchema, searchQuerySchema, sidePageOf, type SidePage, tabCountQuerySchema, teamChangeSchema, queueQuerySchema, quickBodySchema, statusBodySchema, viewQuerySchema } from './work.validation';

const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

const idOf = (req: Request, what: string): string => {
  const parsed = idSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, `${what} not found`);
  return parsed.data;
};

type Res = Parameters<Parameters<typeof catchAsync>[0]>[1];
const ok = (res: Res, message: string, data: unknown) => sendResponse(res, { statusCode: 200, success: true, message, data });

/** ADR 0041: a page of rows in `data`, `{ limit, nextCursor, at, changedIds? }` in `meta`. */
const paged = (res: Res, message: string, limit: number, page: { rows: unknown[]; nextCursor: string | null; changedIds?: string[] }) =>
  sendResponse(res, {
    statusCode: 200,
    success: true,
    message,
    data: page.rows,
    // `at`: the server time of this answer, the client's next `since`.
    meta: { limit, nextCursor: page.nextCursor, at: new Date().toISOString(), ...(page.changedIds ? { changedIds: page.changedIds } : {}) },
  });

/**
 * Issues and Meetings keep `{ counts, items }` in `data`; the cursor goes to `meta`.
 * T-323: asked with `page`, `meta` is `{ page, limit, total, totalPage }` instead.
 */
const pagedBlock = (res: Res, message: string, pg: SidePage, block: { nextCursor: string | null; total: number | null } & Record<string, unknown>) => {
  const { nextCursor, total, ...data } = block;
  const meta = pg.page ? { page: pg.page, limit: pg.limit, total: total ?? 0, totalPage: Math.ceil((total ?? 0) / pg.limit) } : { limit: pg.limit, nextCursor };
  sendResponse(res, { statusCode: 200, success: true, message, data, meta });
};

export const WorkController = {
  counts: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'Counts retrieved', await S.counts(actor, tree));
  }),
  me: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'My Work profile retrieved', await S.me(actor, tree));
  }),
  phrases: catchAsync(async (_req, res) => ok(res, 'Quick updates retrieved', S.phrases())),
  queue: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    const q = queueQuerySchema.parse(req.query);
    paged(res, 'Open queue retrieved', q.limit, await S.queue(actor, tree, q));
  }),
  projects: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    const q = listQuerySchema.parse(req.query);
    paged(res, 'Projects retrieved', q.limit, await S.listProjects(actor, tree, q));
  }),
  tabCounts: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'Tab counts retrieved', await S.tabCounts(actor, tree, tabCountQuerySchema.parse(req.query)));
  }),
  project: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    const { peek } = viewQuerySchema.parse(req.query);
    ok(res, 'Project retrieved', await S.getProject(actor, tree, idOf(req, 'Project'), { peek: !!peek }));
  }),
  // T-194 / ADR 0041
  history: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'History retrieved', await H.history(actor, tree, idOf(req, 'Project'), historyQuerySchema.parse(req.query)));
  }),
  changes: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'Changes retrieved', await H.changes(actor, tree, idOf(req, 'Project'), changesQuerySchema.parse(req.query)));
  }),
  log: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    const q = logQuerySchema.parse(req.query);
    const { nextCursor, ...data } = await H.log(actor, tree, idOf(req, 'Project'), q);
    sendResponse(res, { statusCode: 200, success: true, message: 'Log retrieved', data, meta: { limit: q.limit, nextCursor } });
  }),
  search: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    const q = searchQuerySchema.parse(req.query);
    paged(res, 'Search done', q.limit, await H.search(actor, tree, q));
  }),
  post: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    const body = postBodySchema.parse(req.body);
    const data = await A.post(actor, tree, idOf(req, 'Project'), body);
    // T-308: Sales can send a work update too, so the receiving side follows the sender's side.
    const to = data.side === 'OPERATION' ? SIDE_LABEL.SALES : SIDE_LABEL.OPERATION;
    // ADR 0072: a member's held Draft or Delivery goes to the Lead first, not to Sales.
    ok(res, 'held' in data && data.held ? 'Sent to your Lead for QC. Sales sees it after QC pass.' : `Sent to ${to}`, data);
  }),
  quick: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    const body = quickBodySchema.parse(req.body);
    ok(res, 'Quick update sent', await A.quick(actor, tree, idOf(req, 'Project'), body.phrase, body.orderId));
  }),
  status: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    // T-289: the type is fixed once sent.
    if (req.body && typeof req.body === 'object' && ('kind' in req.body || 'updateType' in req.body)) throw new AppError(400, 'The type cannot change after sending');
    const body = statusBodySchema.parse(req.body);
    const label = body.status === 'DONE' ? 'Done' : 'Acknowledged';
    ok(res, body.copied ? 'Copied for client · marked Done' : `Marked ${label}`, await A.setStatus(actor, tree, idOf(req, 'Item'), body));
  }),
  takeOver: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'Taken over', await A.takeOver(actor, tree, idOf(req, 'Item')));
  }),
  undo: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'Undone', await A.undo(actor, tree, idOf(req, 'Item')));
  }),
  cancel: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'Cancelled', await A.cancel(actor, tree, idOf(req, 'Item')));
  }),
  // T-338 / ADR 0072: Start work moves an order from To do to In progress.
  startWork: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    const data = await A.startWork(actor, tree, idOf(req, 'Order'));
    ok(res, data.message, data);
  }),
  // ADR 0040
  maintenanceOptions: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'Options retrieved', await M.options(actor, tree));
  }),
  maintenanceLookup: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'Lookup done', await M.lookup(actor, tree, M.lookupQuerySchema.parse(req.query)));
  }),
  maintenanceCreate: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'Maintenance project created', await M.create(actor, tree, M.maintenanceBodySchema.parse(req.body)));
  }),
  // ADR 0058
  kamImportSearch: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'KAM rows retrieved', await KI.search(actor, tree, KI.kamImportQuerySchema.parse(req.query)));
  }),
  kamImport: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    const data = await KI.importProject(actor, tree, KI.kamImportBodySchema.parse(req.body));
    sendResponse(res, { statusCode: data.created ? 201 : 200, success: true, message: data.created ? `Project created: ${data.project.name}` : 'Already in portal', data });
  }),
  kamFillNoTeam: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    const data = await kamFillNoTeam(actor, tree);
    ok(res, data.message, data);
  }),
  kamFill: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    const data = await kamFill(actor, tree, idOf(req, 'Project'));
    ok(res, data.message, data);
  }),
  // ADR 0090
  markMaintenance: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, MARKED, await markMaintenance(actor, tree, idOf(req, 'Project')));
  }),
  // ADR 0038
  close: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'Closed', await A.close(actor, tree, idOf(req, 'Project')));
  }),
  openProjects: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    const q = queueQuerySchema.parse(req.query);
    paged(res, 'Open projects retrieved', q.limit, await S.openProjects(actor, tree, q));
  }),
  raiseIssue: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'Issue raised', await E.raiseIssue(actor, tree, idOf(req, 'Project'), issueRaiseSchema.parse(req.body)));
  }),
  issues: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    const q = issueListQuerySchema.parse(req.query);
    const pg = sidePageOf(req.query);
    pagedBlock(res, 'Issues retrieved', pg, await E.listIssues(actor, tree, q.filter, q.projectId, filterQuerySchema.parse(req.query), pg, q.salesTeamId, dhakaDayRange(q.from, q.to)));
  }),
  people: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'People retrieved', await A.meetingPeople(actor, tree, idOf(req, 'Project')));
  }),
  scheduleMeeting: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'Meeting scheduled', await E.scheduleMeeting(actor, tree, idOf(req, 'Project'), meetingCreateSchema.parse(req.body)));
  }),
  changeMeeting: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    const body = meetingChangeSchema.parse(req.body);
    ok(res, 'cancel' in body ? 'Meeting cancelled' : 'Meeting rescheduled', await E.changeMeeting(actor, tree, idOf(req, 'Meeting'), body));
  }),
  // T-170 / ADR 0035
  syncStatus: catchAsync(async (req, res) => {
    const { actor } = caller(req);
    ok(res, 'Sync status retrieved', await T.syncStatus(actor));
  }),
  teamChoices: catchAsync(async (req, res) => {
    const { tree } = caller(req);
    ok(res, 'Teams retrieved', await T.teamChoices(tree));
  }),
  changeTeam: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    ok(res, 'Team changed', await T.changeTeam(actor, tree, idOf(req, 'Project'), teamChangeSchema.parse(req.body).teamId));
  }),
  meetings: catchAsync(async (req, res) => {
    const { actor, tree } = caller(req);
    const pg = sidePageOf(req.query);
    const q = meetingListQuerySchema.parse(req.query);
    pagedBlock(res, 'Meetings retrieved', pg, await E.listMeetings(actor, tree, q.when, filterQuerySchema.parse(req.query), new Date(), pg, { projectId: q.projectId, from: q.from, to: q.to }));
  }),
};
