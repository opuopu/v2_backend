import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as Group from './updateGroup';
import * as Meeting from './updateMeeting.service';
import * as Thread from './updateThread.service';
import {
  answerBodySchema,
  entryIdSchema,
  inboxQuerySchema,
  meetingChangeSchema,
  meetingCreateSchema,
  meetingListQuerySchema,
  needsChangeBodySchema,
  replyBodySchema,
  sentBodySchema,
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

const inbox = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const data = await Thread.inbox(actor, tree, inboxQuerySchema.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'Inbox retrieved', data });
});

const answer = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const id = idOf(req);
  const data = await Thread.answer(actor, tree, id, answerBodySchema.parse(req.body));
  sendResponse(res, { statusCode: 200, success: true, message: 'Update sent to Sales', data });
});

const sent = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const id = idOf(req);
  const { reference } = sentBodySchema.parse(req.body ?? {});
  const data = await Thread.markSent(actor, tree, id, reference);
  sendResponse(res, { statusCode: 200, success: true, message: 'Marked as sent', data });
});

const needsChange = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const id = idOf(req);
  const { reason } = needsChangeBodySchema.parse(req.body);
  const data = await Thread.needsChange(actor, tree, id, reason);
  sendResponse(res, { statusCode: 200, success: true, message: 'Sent back to Operation', data });
});

const cancel = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const data = await Thread.cancel(actor, tree, idOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Update cancelled', data });
});

const undo = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const data = await Thread.undo(actor, tree, idOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Mark sent undone', data });
});

const group = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const data = await Group.groupView(actor, tree, idOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Update group retrieved', data });
});

const reply = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const id = idOf(req);
  const data = await Group.replyToUpdate(actor, tree, id, replyBodySchema.parse(req.body));
  sendResponse(res, { statusCode: 201, success: true, message: 'Reply sent', data });
});

const scheduleMeeting = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const data = await Meeting.scheduleMeeting(actor, tree, idOf(req), meetingCreateSchema.parse(req.body));
  sendResponse(res, { statusCode: 201, success: true, message: 'Meeting scheduled', data });
});

const changeMeeting = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const meetingId = entryIdSchema.safeParse(req.params.meetingId);
  if (!meetingId.success) throw new AppError(404, 'Meeting not found');
  const data = await Meeting.changeMeeting(actor, tree, idOf(req), meetingId.data, meetingChangeSchema.parse(req.body));
  sendResponse(res, { statusCode: 200, success: true, message: 'Meeting updated', data });
});

const listMeetings = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const data = await Meeting.listMeetings(actor, tree, meetingListQuerySchema.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'Meetings retrieved', data });
});

export const UpdateThreadController = { inbox, answer, sent, needsChange, cancel, undo, group, reply, scheduleMeeting, changeMeeting, listMeetings };
