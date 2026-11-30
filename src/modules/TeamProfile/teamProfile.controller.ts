import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as Service from './teamProfile.service';
import { addProfilesBodySchema, idSchema, moveProfilesBodySchema } from './teamProfile.validation';

const actorOf = (req: Request) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor;
};

const treeOf = (req: Request) => {
  if (!req.orgTree) throw new AppError(401, 'You are not logged in');
  return req.orgTree;
};

const idOf = (value: unknown, what: string): string => {
  const parsed = idSchema.safeParse(value);
  if (!parsed.success) throw new AppError(404, `${what} not found`);
  return parsed.data;
};

const list = catchAsync(async (req, res) => {
  const data = await Service.listTeamProfiles(actorOf(req), treeOf(req), idOf(req.params.id, 'Team'));
  sendResponse(res, { statusCode: 200, success: true, message: 'Profiles retrieved', data });
});

const add = catchAsync(async (req, res) => {
  const input = addProfilesBodySchema.parse(req.body);
  const data = await Service.addTeamProfiles(actorOf(req), treeOf(req), idOf(req.params.id, 'Team'), input.names);
  sendResponse(res, { statusCode: 200, success: true, message: 'Profiles added', data });
});

const move = catchAsync(async (req, res) => {
  const input = moveProfilesBodySchema.parse(req.body);
  const data = await Service.moveTeamProfiles(actorOf(req), treeOf(req), idOf(req.params.id, 'Team'), input.profileIds);
  sendResponse(res, { statusCode: 200, success: true, message: 'Profiles moved', data });
});

const remove = catchAsync(async (req, res) => {
  const data = await Service.removeTeamProfile(
    actorOf(req),
    treeOf(req),
    idOf(req.params.id, 'Team'),
    idOf(req.params.profileId, 'Profile'),
  );
  sendResponse(res, { statusCode: 200, success: true, message: 'Profile removed from the team', data });
});

export const TeamProfileController = { list, add, move, remove };
