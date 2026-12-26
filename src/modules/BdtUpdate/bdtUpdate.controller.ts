import { Request } from 'express';
import { z } from 'zod';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as Service from './bdtUpdate.service';
import { allQuerySchema, inboxQuerySchema, listQuerySchema, markSentBodySchema, profilesQuerySchema, sendBodySchema } from './bdtUpdate.validation';

// ADR 0123: BDT Send update.

const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};
const idOf = (req: Request) => z.string().uuid('Update not found').parse(req.params.id);

const send = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const data = await Service.sendUpdate(actor, tree, sendBodySchema.parse(req.body));
  sendResponse(res, { statusCode: 201, success: true, message: 'Update sent', data });
});

const mine = catchAsync(async (req, res) => {
  const { actor } = caller(req);
  const { page, limit } = listQuerySchema.parse(req.query);
  const { rows, meta } = await Service.myUpdates(actor, page, limit);
  sendResponse(res, { statusCode: 200, success: true, message: 'My updates', meta, data: rows });
});

const inbox = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const { status, page, limit } = inboxQuerySchema.parse(req.query);
  const { rows, meta } = await Service.inbox(actor, tree, status, page, limit);
  sendResponse(res, { statusCode: 200, success: true, message: 'BDT updates', meta, data: rows });
});

const markSent = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const data = await Service.markSent(actor, tree, idOf(req), markSentBodySchema.parse(req.body));
  sendResponse(res, { statusCode: 200, success: true, message: 'Marked sent', data });
});

const profiles = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const { q } = profilesQuerySchema.parse(req.query);
  sendResponse(res, { statusCode: 200, success: true, message: 'Profiles', data: await Service.suggestProfiles(actor, tree, q) });
});

// ADR 0124: the one Updates list, its profile filter, and delete while WIP.
const list = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const { rows, meta } = await Service.listAll(actor, tree, allQuerySchema.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'BDT updates', meta, data: rows });
});

const profileOptions = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Profiles', data: await Service.profileOptions(actor, tree) });
});

const remove = catchAsync(async (req, res) => {
  const { actor } = caller(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Update deleted', data: await Service.deleteUpdate(actor, idOf(req)) });
});

export const BdtUpdateController = { send, mine, inbox, markSent, profiles, list, profileOptions, remove };
