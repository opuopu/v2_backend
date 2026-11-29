import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as Service from './project.service';
import { createClientGroup, findProjects } from './project.finder';
import {
  assigneeParamsSchema,
  countProjectsQuery,
  clientGroupBody,
  findProjectsQuery,
  listProjectsQuery,
  projectIdSchema,
} from './project.validation';

const context = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

const list = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const { data, meta } = await Service.listProjects(actor, tree, listProjectsQuery.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'Projects retrieved', data, meta });
});

const counts = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const data = await Service.countProjects(actor, tree, countProjectsQuery.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'Project counts retrieved', data });
});

const find = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const data = await findProjects(actor, tree, findProjectsQuery.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'Projects found', data });
});

const clientGroup = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const data = await createClientGroup(actor, tree, clientGroupBody.parse(req.body));
  sendResponse(res, { statusCode: data.created ? 201 : 200, success: true, message: data.created ? 'Group created' : 'Group already exists', data });
});

const get = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const id = projectIdSchema.safeParse(req.params.id);
  if (!id.success) throw new AppError(404, 'Project not found');
  const data = await Service.getProject(actor, tree, id.data);
  sendResponse(res, { statusCode: 200, success: true, message: 'Project retrieved', data });
});

const params = (req: Request) => {
  const parsed = assigneeParamsSchema.safeParse(req.params);
  if (!parsed.success) throw new AppError(404, 'Project not found');
  return parsed.data;
};

const assign = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const { id, userId } = params(req);
  const data = await Service.assignMember(actor, tree, id, userId);
  sendResponse(res, { statusCode: 200, success: true, message: data.assigned ? 'Member assigned' : 'Already assigned', data });
});

const unassign = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const { id, userId } = params(req);
  await Service.unassignMember(actor, tree, id, userId);
  sendResponse(res, { statusCode: 200, success: true, message: 'Member unassigned', data: null });
});

export const ProjectController = { list, counts, find, clientGroup, get, assign, unassign };
