import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as Service from './updateSheet.service';
import {
  commentBodySchema,
  entryBodySchema,
  entryIdSchema,
  listEntriesQuerySchema,
  markSentBodySchema,
  salesNoteBodySchema,
} from './updateSheet.validation';

const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

const idOf = (req: Request): string => {
  const parsed = entryIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, 'Update sheet entry not found');
  return parsed.data;
};

const list = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const query = listEntriesQuerySchema.parse(req.query);
  const { data, meta } = await Service.listEntries(actor, tree, query);
  sendResponse(res, { statusCode: 200, success: true, message: 'Update sheet entries retrieved', data, meta });
});

const getOne = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const data = await Service.getEntry(actor, tree, entryIdSchema.parse(req.params.id));
  sendResponse(res, { statusCode: 200, success: true, message: 'Update sheet entry retrieved', data });
});

const create = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const body = entryBodySchema.parse(req.body);
  const data = await Service.createEntry(actor, tree, body);
  sendResponse(res, { statusCode: 201, success: true, message: 'Update sheet entry created', data });
});

const update = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const id = idOf(req);
  const body = entryBodySchema.parse(req.body);
  const data = await Service.updateEntry(actor, tree, id, body);
  sendResponse(res, { statusCode: 200, success: true, message: 'Update sheet entry updated', data });
});

const remove = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  await Service.deleteEntry(actor, tree, idOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Update sheet entry deleted', data: null });
});

const tlCheck = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const data = await Service.toggleTlCheck(actor, tree, idOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'TL check changed', data });
});

const markSent = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const id = idOf(req);
  const { reference } = markSentBodySchema.parse(req.body);
  const data = await Service.markSent(actor, tree, id, reference);
  sendResponse(res, { statusCode: 200, success: true, message: 'Marked as sent', data });
});

const salesNote = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const id = idOf(req);
  const { note } = salesNoteBodySchema.parse(req.body);
  const data = await Service.addSalesNote(actor, tree, id, note);
  sendResponse(res, { statusCode: 200, success: true, message: 'Sales note added', data });
});

const activities = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const data = await Service.listActivities(actor, tree, idOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Activities retrieved', data });
});

const comment = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const id = idOf(req);
  const { content } = commentBodySchema.parse(req.body);
  const data = await Service.addComment(actor, tree, id, content);
  sendResponse(res, { statusCode: 201, success: true, message: 'Comment added', data });
});

export const UpdateSheetController = {
  list,
  getOne,
  create,
  update,
  remove,
  tlCheck,
  markSent,
  salesNote,
  activities,
  comment,
};
