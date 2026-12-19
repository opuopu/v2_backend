import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as ProfileService from './profile.service';
import { listManagedProfiles, profileLog, profileOptions } from './profile.manage';
import { moveTeamProfiles } from '../TeamProfile/teamProfile.service';
import {
  assignBodySchema,
  logQuerySchema,
  manageQuerySchema,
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

const remove = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const parsed = profileIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, 'Profile not found');
  const data = await ProfileService.deleteProfile(actor, treeOf(req), parsed.data);
  sendResponse(res, { statusCode: 200, success: true, message: 'Profile deleted', data });
});

const manage = catchAsync(async (req, res) => {
  const q = manageQuerySchema.parse(req.query);
  const { data, nextCursor, total } = await listManagedProfiles(actorOf(req), treeOf(req), q);
  const meta = q.page ? { page: q.page, limit: q.limit, total: total ?? 0, totalPage: Math.ceil((total ?? 0) / q.limit) } : { limit: q.limit, nextCursor };
  sendResponse(res, { statusCode: 200, success: true, message: 'Profiles retrieved', data, meta });
});

/** ADR 0098: teams and free KAM names for the Add box. */
const options = catchAsync(async (req, res) => {
  const data = await profileOptions(actorOf(req), treeOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Profile options', data });
});

const log = catchAsync(async (req, res) => {
  const q = logQuerySchema.parse(req.query);
  const { data, nextCursor } = await profileLog(actorOf(req), treeOf(req), q);
  sendResponse(res, { statusCode: 200, success: true, message: 'Profile log', data, meta: { limit: q.limit, nextCursor } });
});

/** ADR 0048: bulk assign or move; the move rule is checked on both teams per profile. */
const assign = catchAsync(async (req, res) => {
  const body = assignBodySchema.parse(req.body);
  const data = await moveTeamProfiles(actorOf(req), treeOf(req), body.teamId, body.profileIds);
  sendResponse(res, { statusCode: 200, success: true, message: 'Profiles assigned', data });
});

export const ProfileController = { list, create, update, remove, manage, log, assign, options };
