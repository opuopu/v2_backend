import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as Service from './profileStation.service';
import {
  boardQuerySchema,
  createStationBodySchema,
  idSchema,
  placeProfileBodySchema,
  updateStationBodySchema,
} from './profileStation.validation';

const actorOf = (req: Request) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor;
};

const treeOf = (req: Request) => {
  if (!req.orgTree) throw new AppError(401, 'You are not logged in');
  return req.orgTree;
};

const idOf = (req: Request, what: string): string => {
  const parsed = idSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, `${what} not found`);
  return parsed.data;
};

const teams = catchAsync(async (req, res) => {
  const data = await Service.listTeams(actorOf(req), treeOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Sales teams retrieved', data });
});

const board = catchAsync(async (req, res) => {
  const query = boardQuerySchema.parse(req.query);
  const data = await Service.getBoard(actorOf(req), treeOf(req), query.teamId, query.q || undefined);
  sendResponse(res, { statusCode: 200, success: true, message: 'Stations retrieved', data });
});

const create = catchAsync(async (req, res) => {
  const input = createStationBodySchema.parse(req.body);
  const data = await Service.createStation(actorOf(req), treeOf(req), input);
  sendResponse(res, { statusCode: 201, success: true, message: 'Station created', data });
});

const update = catchAsync(async (req, res) => {
  const id = idOf(req, 'Station');
  const input = updateStationBodySchema.parse(req.body);
  const data = await Service.updateStation(actorOf(req), treeOf(req), id, input);
  sendResponse(res, { statusCode: 200, success: true, message: 'Station updated', data });
});

const remove = catchAsync(async (req, res) => {
  await Service.deleteStation(actorOf(req), treeOf(req), idOf(req, 'Station'));
  sendResponse(res, { statusCode: 200, success: true, message: 'Station deleted', data: null });
});

const place = catchAsync(async (req, res) => {
  const id = idOf(req, 'Profile');
  const input = placeProfileBodySchema.parse(req.body);
  const data = await Service.placeProfile(actorOf(req), treeOf(req), id, input);
  sendResponse(res, { statusCode: 200, success: true, message: 'Profile moved', data });
});

export const ProfileStationController = { teams, board, create, update, remove, place };
