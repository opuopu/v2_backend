import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as Service from './station.service';
import { joinBodySchema, stationBodySchema, stationIdSchema, validateProfilesBodySchema } from './station.validation';

const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

const idOf = (req: Request): string => {
  const parsed = stationIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, 'Station not found');
  return parsed.data;
};

const list = catchAsync(async (req, res) => {
  const data = await Service.listStations(caller(req).actor);
  sendResponse(res, { statusCode: 200, success: true, message: 'Stations retrieved', data });
});

const create = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const data = await Service.createStation(actor, tree, stationBodySchema.parse(req.body));
  sendResponse(res, { statusCode: 201, success: true, message: 'Station created', data });
});

const update = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const id = idOf(req);
  const data = await Service.updateStation(actor, tree, id, stationBodySchema.parse(req.body));
  sendResponse(res, { statusCode: 200, success: true, message: 'Station updated', data });
});

const remove = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  await Service.deleteStation(actor, tree, idOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Station deleted', data: null });
});

const removeAll = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  await Service.deleteAllStations(actor, tree);
  sendResponse(res, { statusCode: 200, success: true, message: 'All stations deleted', data: null });
});

const join = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const id = idOf(req);
  const { profiles } = joinBodySchema.parse(req.body);
  const data = await Service.joinStation(actor, tree, id, profiles);
  sendResponse(res, { statusCode: 200, success: true, message: 'You joined the station', data });
});

const leave = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  await Service.leaveStation(actor, tree, idOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Your assignment was removed', data: null });
});

const validateProfiles = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const { value } = validateProfilesBodySchema.parse(req.body);
  const invalidNames = await Service.validateProfileNames(actor, tree, value);
  sendResponse(res, { statusCode: 200, success: true, message: 'Profile names checked', data: { invalidNames } });
});

export const StationController = { list, create, update, remove, removeAll, join, leave, validateProfiles };
