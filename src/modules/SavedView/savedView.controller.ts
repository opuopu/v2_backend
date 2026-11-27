import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as Service from './savedView.service';
import { createViewBodySchema, listViewsQuery, updateViewBodySchema, viewIdSchema } from './savedView.validation';

const meOf = (req: Request): string => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor.id;
};

const idOf = (req: Request): string => {
  const parsed = viewIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, 'View not found');
  return parsed.data;
};

const list = catchAsync(async (req, res) => {
  const { page } = listViewsQuery.parse(req.query);
  const data = await Service.listViews(meOf(req), page);
  sendResponse(res, { statusCode: 200, success: true, message: 'Views retrieved', data });
});

const create = catchAsync(async (req, res) => {
  const data = await Service.createView(meOf(req), createViewBodySchema.parse(req.body));
  sendResponse(res, { statusCode: 201, success: true, message: 'View saved', data });
});

const update = catchAsync(async (req, res) => {
  const data = await Service.updateView(meOf(req), idOf(req), updateViewBodySchema.parse(req.body));
  sendResponse(res, { statusCode: 200, success: true, message: 'View changed', data });
});

const remove = catchAsync(async (req, res) => {
  await Service.deleteView(meOf(req), idOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'View removed', data: null });
});

export const SavedViewController = { list, create, update, remove };
