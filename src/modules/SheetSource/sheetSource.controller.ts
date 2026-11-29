import { Request } from 'express';
import { z } from 'zod';
import AppError from '../../errors/AppError';
import { paginationQuery } from '../../utils/pagination';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as Service from './sheetSource.service';
import { createSheetSourceBodySchema } from './sheetSource.validation';

const context = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

const list = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const { data, meta } = await Service.listSheetSources(actor, tree, paginationQuery.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'Sheet sources retrieved', data, meta });
});

const create = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const input = createSheetSourceBodySchema.parse(req.body);
  const data = await Service.registerSheetSource(actor, tree, input);
  sendResponse(res, { statusCode: 201, success: true, message: 'Sheet registered', data });
});

const createOlder = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const input = createSheetSourceBodySchema.parse(req.body);
  const data = await Service.registerOlderSheetSource(actor, tree, input);
  sendResponse(res, { statusCode: 201, success: true, message: 'Older sheet registered', data });
});

const syncOlder = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) throw new AppError(404, 'Sheet not found');
  const data = await Service.syncOlderSheetSource(actor, tree, id.data);
  sendResponse(res, { statusCode: 200, success: true, message: 'Older sheet synced', data });
});

export const SheetSourceController = { list, create, createOlder, syncOlder };
