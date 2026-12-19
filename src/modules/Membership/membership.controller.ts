import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as MembershipService from './membership.service';
import {
  addMemberBodySchema,
  candidateQuerySchema,
  changePositionBodySchema,
  membershipIdSchema,
  moveMemberBodySchema,
} from './membership.validation';

const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

const membershipId = (req: Request): string => {
  const parsed = membershipIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, 'Membership not found');
  return parsed.data;
};

const add = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const input = addMemberBodySchema.parse(req.body);
  const data = await MembershipService.addMember(actor, tree, input);
  sendResponse(res, { statusCode: 201, success: true, message: 'Member added', data });
});

const changePosition = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const id = membershipId(req);
  const input = changePositionBodySchema.parse(req.body);
  const data = await MembershipService.changePosition(actor, tree, id, input.position);
  sendResponse(res, { statusCode: 200, success: true, message: 'Position changed', data });
});

const remove = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  await MembershipService.removeMember(actor, tree, membershipId(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Member removed', data: null });
});

const move = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const id = membershipId(req);
  const input = moveMemberBodySchema.parse(req.body);
  const data = await MembershipService.moveMember(actor, tree, id, input);
  sendResponse(res, { statusCode: 200, success: true, message: 'Member moved', data });
});

const candidates = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const { q, teamId } = candidateQuerySchema.parse(req.query);
  const data = await MembershipService.searchCandidates(actor, tree, q, teamId);
  sendResponse(res, { statusCode: 200, success: true, message: 'Users found', data });
});

export const MembershipController = { add, changePosition, remove, move, candidates };
