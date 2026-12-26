import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { listIssues, summarizeIssues } from './issue.list';
import * as Service from './issue.service';
import * as Off from './issue.offportal';
import { issueListRow } from '../Work/work.extras';
import {
  autofillQuery,
  changeStatusBodySchema,
  commentBodySchema,
  createIssueBodySchema,
  issueFiltersQuery,
  issueIdSchema,
  listIssuesQuery,
  updateIssueBodySchema,
} from './issue.validation';

const context = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

const idOf = (req: Request): string => {
  const parsed = issueIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, 'Issue not found');
  return parsed.data;
};

// A stale version answers 409 with the newer row, so the grid can reload it.
const reply = (res: Parameters<typeof sendResponse>[0], result: Service.WriteResult, message: string) =>
  result.ok
    ? sendResponse(res, { statusCode: 200, success: true, message, data: result.issue })
    : sendResponse(res, {
        statusCode: 409,
        success: false,
        message: 'This row changed since you loaded it',
        data: result.current,
      });

const lookup = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const { orderNumber } = autofillQuery.parse(req.query);
  const data = await Service.autofill(actor, tree, orderNumber);
  sendResponse(res, { statusCode: 200, success: true, message: 'Autofill retrieved', data });
});

const list = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const { data, meta } = await listIssues(actor, tree, listIssuesQuery.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'Issues retrieved', data, meta });
});

const summary = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const data = await summarizeIssues(actor, tree, issueFiltersQuery.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'Issue summary retrieved', data });
});

const create = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const data = await Service.createIssue(actor, tree, createIssueBodySchema.parse(req.body));
  sendResponse(res, { statusCode: 201, success: true, message: 'Issue raised', data });
});

const get = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const data = await Service.getIssue(actor, tree, idOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Issue retrieved', data });
});

const update = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  reply(res, await Service.updateIssue(actor, tree, idOf(req), updateIssueBodySchema.parse(req.body)), 'Issue updated');
});

const status = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  reply(res, await Service.changeStatus(actor, tree, idOf(req), changeStatusBodySchema.parse(req.body)), 'Status changed');
});

const activities = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const data = await Service.listActivities(actor, tree, idOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'History retrieved', data });
});

const comment = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const { note } = commentBodySchema.parse(req.body);
  const data = await Service.addComment(actor, tree, idOf(req), note);
  sendResponse(res, { statusCode: 201, success: true, message: 'Comment added', data });
});

// ADR 0128: an issue for a project that is not in the portal, and its routing to a team and members.
const raiseOptions = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Raise options retrieved', data: await Off.raiseOptions(actor, tree) });
});

const raiseWithoutProject = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const id = await Off.raiseWithoutProject(actor, tree, Off.raiseWithoutProjectSchema.parse(req.body));
  sendResponse(res, { statusCode: 201, success: true, message: 'Issue raised', data: await issueListRow(actor, tree, id) });
});

const assignTeam = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const id = idOf(req);
  await Off.assignTeam(actor, tree, id, Off.assignTeamSchema.parse(req.body).teamId);
  sendResponse(res, { statusCode: 200, success: true, message: 'Team assigned', data: await issueListRow(actor, tree, id) });
});

const assignMembers = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const id = idOf(req);
  await Off.assignMembers(actor, tree, id, Off.assignMembersSchema.parse(req.body).userIds);
  sendResponse(res, { statusCode: 200, success: true, message: 'Members assigned', data: await issueListRow(actor, tree, id) });
});

export const IssueController = { list, summary, lookup, create, get, update, status, activities, comment, raiseOptions, raiseWithoutProject, assignTeam, assignMembers };
