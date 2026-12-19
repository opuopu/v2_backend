import { Request } from 'express';
import type { ZodTypeAny, z } from 'zod';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as ShiftService from './shift.service';
import * as SessionService from './shiftSession.service';
import * as HoldService from './shiftHold.service';
import * as MemberService from './shiftMember.service';
import { searchProfiles } from './shiftSearch.service';
import {
  BAD_INPUT,
  addProfileBodySchema,
  allowBodySchema,
  liveQuerySchema,
  memberBodySchema,
  profileSearchQuerySchema,
  startWithProfilesBodySchema,
  createShiftBodySchema,
  listShiftsQuerySchema,
  shiftIdSchema,
  startShiftBodySchema,
  takeOverBodySchema,
  updateShiftBodySchema,
} from './shift.validation';

const actorOf = (req: Request) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor;
};

// The first problem as one plain sentence, not the generic validation error.
const parseBody = <S extends ZodTypeAny>(schema: S, body: unknown): z.infer<S> => {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new AppError(400, parsed.error.issues[0]?.message ?? BAD_INPUT);
  return parsed.data;
};

const list = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const query = listShiftsQuerySchema.safeParse(req.query);
  const includeInactive = query.success && query.data.includeInactive === 'true';
  const data = await ShiftService.listShifts(actor, includeInactive);
  sendResponse(res, { statusCode: 200, success: true, message: 'Shifts retrieved', data });
});

const create = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  await ShiftService.requireEditor(actor);
  const input = parseBody(createShiftBodySchema, req.body);
  const data = await ShiftService.createShift(actor, input);
  sendResponse(res, { statusCode: 201, success: true, message: 'Saved.', data });
});

const update = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  await ShiftService.requireEditor(actor);
  const id = shiftIdSchema.safeParse(req.params.id);
  if (!id.success) throw new AppError(404, ShiftService.NOT_FOUND);
  const input = parseBody(updateShiftBodySchema, req.body);
  const data = await ShiftService.updateShift(actor, id.data, input);
  sendResponse(res, { statusCode: 200, success: true, message: 'Saved.', data });
});

// ───────── T-276: shift sessions and holds ─────────

const startData = catchAsync(async (req, res) => {
  const data = await SessionService.startData(actorOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Start shift data retrieved', data });
});

const mySession = catchAsync(async (req, res) => {
  const data = await SessionService.myShift(actorOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: data ? 'On shift' : 'Not on shift', data });
});

const start = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const input = parseBody(startShiftBodySchema, req.body);
  const data = await SessionService.startShift(actor, input);
  const n = data?.holds.length ?? 0;
  sendResponse(res, { statusCode: 201, success: true, message: `Shift started. You hold ${n} profile${n === 1 ? '' : 's'}.`, data });
});

const addProfile = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const input = parseBody(addProfileBodySchema, req.body);
  const data = await SessionService.addProfile(actor, input.profileId);
  sendResponse(res, { statusCode: 200, success: true, message: 'Profile added.', data });
});

const releaseProfile = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const id = shiftIdSchema.safeParse(req.params.profileId);
  if (!id.success) throw new AppError(404, SessionService.NOT_HELD_BY_YOU);
  const data = await SessionService.releaseProfile(actor, id.data);
  sendResponse(res, { statusCode: 200, success: true, message: 'Profile released.', data });
});

const end = catchAsync(async (req, res) => {
  const ended = await SessionService.endShift(actorOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: ended ? 'Shift ended.' : 'Not on shift', data: { ended } });
});

// ───────── T-277: take over, Lead actions, allow list, Live profiles ─────────

const idParam = (value: unknown, notFound: string): string => {
  const id = shiftIdSchema.safeParse(value);
  if (!id.success) throw new AppError(404, notFound);
  return id.data;
};

const takeOver = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const profileId = idParam(req.params.profileId, HoldService.PROFILE_GONE);
  const { shiftId } = parseBody(takeOverBodySchema, req.body ?? {});
  const data = await HoldService.takeOver(actor, profileId, shiftId ?? null);
  const name = data?.holds.find((h) => h.profileId === profileId)?.profileName ?? 'the profile';
  sendResponse(res, { statusCode: 200, success: true, message: `You now hold ${name}.`, data });
});

const leadRelease = catchAsync(async (req, res) => {
  const data = await HoldService.leadRelease(actorOf(req), idParam(req.params.profileId, HoldService.PROFILE_GONE));
  sendResponse(res, { statusCode: 200, success: true, message: 'Profile released.', data });
});

const leadGive = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const profileId = idParam(req.params.profileId, HoldService.PROFILE_GONE);
  const input = parseBody(memberBodySchema, req.body);
  const data = await HoldService.leadGive(actor, profileId, input.userId);
  sendResponse(res, { statusCode: 200, success: true, message: 'Profile given.', data });
});

const leadTemporary = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const profileId = idParam(req.params.profileId, HoldService.PROFILE_GONE);
  const input = parseBody(memberBodySchema, req.body);
  const data = await HoldService.leadTemporaryAccess(actor, profileId, input.userId);
  sendResponse(res, { statusCode: 200, success: true, message: 'Access given.', data });
});

const live = catchAsync(async (req, res) => {
  const q = liveQuerySchema.safeParse(req.query);
  if (!q.success) throw new AppError(403, ShiftService.FORBIDDEN);
  const data = await HoldService.liveProfiles(actorOf(req), q.data.teamId);
  sendResponse(res, { statusCode: 200, success: true, message: 'Live profiles retrieved', data });
});

const profileSearch = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const data = await searchProfiles(actor, () => parseBody(profileSearchQuerySchema, req.query).q);
  sendResponse(res, { statusCode: 200, success: true, message: 'Profiles found', data });
});

const startWithProfiles = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const input = parseBody(startWithProfilesBodySchema, req.body);
  const data = await MemberService.startWithProfiles(actor, input);
  const n = data?.holds.length ?? 0;
  const failedNote = data && data.failed.length > 0 ? ` Could not take ${data.failed.length}.` : '';
  sendResponse(res, { statusCode: 201, success: true, message: `Shift started. You hold ${n} profile${n === 1 ? '' : 's'}.${failedNote}`, data });
});

const nobodyHolding = catchAsync(async (req, res) => {
  const data = await HoldService.nobodyHolding(actorOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Nobody holding retrieved', data });
});

const listAllows = catchAsync(async (req, res) => {
  const data = await HoldService.listAllows(actorOf(req), idParam(req.params.userId, ShiftService.FORBIDDEN));
  sendResponse(res, { statusCode: 200, success: true, message: 'Allowed profiles retrieved', data });
});

const addAllow = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const userId = idParam(req.params.userId, ShiftService.FORBIDDEN);
  const input = parseBody(allowBodySchema, req.body);
  const data = await HoldService.addAllow(actor, userId, input.profileId);
  sendResponse(res, { statusCode: 201, success: true, message: 'Saved.', data });
});

const removeAllow = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const userId = idParam(req.params.userId, ShiftService.FORBIDDEN);
  const profileId = idParam(req.params.profileId, HoldService.NOT_ON_LIST);
  const data = await HoldService.removeAllow(actor, userId, profileId);
  sendResponse(res, { statusCode: 200, success: true, message: 'Removed.', data });
});

export const ShiftController = {
  list,
  create,
  update,
  startData,
  mySession,
  start,
  addProfile,
  releaseProfile,
  end,
  takeOver,
  leadRelease,
  leadGive,
  leadTemporary,
  live,
  profileSearch,
  startWithProfiles,
  nobodyHolding,
  listAllows,
  addAllow,
  removeAllow,
};
