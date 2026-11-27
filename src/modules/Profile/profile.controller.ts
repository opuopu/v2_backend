import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as ProfileService from './profile.service';
import {
  createProfileBodySchema,
  listProfilesQuerySchema,
  profileIdSchema,
  updateProfileBodySchema,
} from './profile.validation';

const actorOf = (req: Request) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor;
};

const treeOf = (req: Request) => {
  if (!req.orgTree) throw new AppError(401, 'You are not logged in');
  return req.orgTree;
};

const list = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const query = listProfilesQuerySchema.parse(req.query);
  const data = await ProfileService.listProfiles(actor, treeOf(req), query.includeInactive === 'true');
  sendResponse(res, { statusCode: 200, success: true, message: 'Profiles retrieved', data });
});

const create = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const input = createProfileBodySchema.parse(req.body);
  const data = await ProfileService.createProfile(actor, treeOf(req), input);
  sendResponse(res, { statusCode: 201, success: true, message: 'Profile created', data });
});

const update = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const parsed = profileIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, 'Profile not found');
  const input = updateProfileBodySchema.parse(req.body);
  const data = await ProfileService.updateProfile(actor, treeOf(req), parsed.data, input);
  sendResponse(res, { statusCode: 200, success: true, message: 'Profile updated', data });
});

export const ProfileController = { list, create, update };
