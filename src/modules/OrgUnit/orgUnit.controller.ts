import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as OrgUnitService from './orgUnit.service';
import {
  changeLeadBodySchema,
  createTeamBodySchema,
  createUnitBodySchema,
  moveTeamBodySchema,
  renameUnitBodySchema,
  unitIdSchema,
} from './orgUnit.validation';

const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

const unitId = (req: Request): string => {
  const parsed = unitIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, 'Unit not found');
  return parsed.data;
};

const orgTreeView = catchAsync(async (req, res) => {
  const c = caller(req);
  const data = await OrgUnitService.getOrgTreeView(c.actor, c.tree);
  sendResponse(res, { statusCode: 200, success: true, message: 'Org tree', data });
});

const teamView = catchAsync(async (req, res) => {
  const c = caller(req);
  const data = await OrgUnitService.getTeamView(c.actor, c.tree);
  sendResponse(res, { statusCode: 200, success: true, message: 'Team', data });
});

const create = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const input = createUnitBodySchema.parse(req.body);
  const data = await OrgUnitService.createUnit(actor, tree, input);
  sendResponse(res, { statusCode: 201, success: true, message: 'Unit created', data });
});

const rename = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const id = unitId(req);
  const input = renameUnitBodySchema.parse(req.body);
  const data = await OrgUnitService.renameUnit(actor, tree, id, input);
  sendResponse(res, { statusCode: 200, success: true, message: 'Unit renamed', data });
});

const close = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const data = await OrgUnitService.closeUnit(actor, tree, unitId(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Unit closed', data });
});

const createTeam = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const input = createTeamBodySchema.parse(req.body);
  const data = await OrgUnitService.createTeam(actor, tree, input);
  sendResponse(res, { statusCode: 201, success: true, message: 'Team created', data });
});

const changeLead = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const id = unitId(req);
  const input = changeLeadBodySchema.parse(req.body);
  const data = await OrgUnitService.changeLead(actor, tree, id, input);
  sendResponse(res, { statusCode: 200, success: true, message: 'Lead changed', data });
});

const move = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const id = unitId(req);
  const data = await OrgUnitService.moveTeam(actor, tree, id, moveTeamBodySchema.parse(req.body));
  sendResponse(res, { statusCode: 200, success: true, message: 'Team moved', data });
});

const reopen = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const data = await OrgUnitService.reopenUnit(actor, tree, unitId(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Unit opened', data });
});

const closed = catchAsync(async (req, res) => {
  const { actor } = caller(req);
  const data = await OrgUnitService.listClosedUnits(actor);
  sendResponse(res, { statusCode: 200, success: true, message: 'Closed units', data });
});

export const OrgUnitController = { tree: orgTreeView, team: teamView, create, createTeam, rename, changeLead, close, move, reopen, closed };
