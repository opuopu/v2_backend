import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { buildMeta } from '../../utils/pagination';
import * as ProfileService from './profile.service';
import { listManagedProfiles, profileLog, profileOptions } from './profile.manage';
import { accessBodySchema, listAccess, setAccess } from './profile.access';
import { importBodySchema, importProfiles } from './profile.import';
import { sheetHas } from './profile.sheet';
import { canOpenProfilesPage } from '../../authz/rules';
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
  sendResponse(res, { statusCode: 200, success: true, message: data.hidden ? 'Profile hidden' : 'Profile deleted', data });
});

const deleteCheck = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const parsed = profileIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, 'Profile not found');
  const data = await ProfileService.deleteCheck(actor, treeOf(req), parsed.data);
  sendResponse(res, { statusCode: 200, success: true, message: data.reasons.length ? 'Not yet' : 'Ready to delete', data });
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

/** T-410: GET /profiles/sheet-name?name=: whether the KAM sheet has this name, for the Add profile hint. */
const sheetName = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const tree = treeOf(req);
  if (!canOpenProfilesPage(actor, tree)) throw new AppError(403, 'You are not allowed to do this');
  const data = await sheetHas(String(req.query.name ?? '').slice(0, 200));
  sendResponse(res, { statusCode: 200, success: true, message: 'KAM sheet name', data });
});

const log = catchAsync(async (req, res) => {
  const q = logQuerySchema.parse(req.query);
  const { data, total } = await profileLog(actorOf(req), treeOf(req), q);
  sendResponse(res, { statusCode: 200, success: true, message: 'Profile log', data, meta: buildMeta(q.page, q.limit, total) });
});

/** ADR 0048: bulk assign or move; the move rule is checked on both teams per profile. */
const assign = catchAsync(async (req, res) => {
  const body = assignBodySchema.parse(req.body);
  const data = await moveTeamProfiles(actorOf(req), treeOf(req), body.teamId, body.profileIds);
  sendResponse(res, { statusCode: 200, success: true, message: 'Profiles assigned', data });
});

/** ADR 0122: add profiles from CSV rows; dryRun answers first. */
const importCsv = catchAsync(async (req, res) => {
  const body = importBodySchema.parse(req.body);
  const data = await importProfiles(actorOf(req), treeOf(req), body);
  sendResponse(res, { statusCode: 200, success: true, message: body.dryRun ? 'Profiles checked' : 'Profiles imported', data });
});

/** ADR 0122: BDT members and their profile access (Super Admin only). */
const access = catchAsync(async (req, res) => {
  const data = await listAccess(actorOf(req), treeOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Profile access', data });
});

const setAccessFor = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const id = profileIdSchema.safeParse(req.params.userId);
  if (!id.success) throw new AppError(400, 'Invalid user');
  const body = accessBodySchema.parse(req.body);
  const data = await setAccess(actor, treeOf(req), id.data, body.on);
  sendResponse(res, { statusCode: 200, success: true, message: 'Profile access saved', data });
});

export const ProfileController = { list, create, update, remove, deleteCheck, sheetName, manage, log, assign, options, importCsv, access, setAccessFor };
