import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as Service from './complaint.service';
import {
  changeStatusBodySchema,
  complaintIdSchema,
  createComplaintBodySchema,
  listComplaintsQuerySchema,
  userIdSchema,
} from './complaint.validation';

const actorOf = (req: Request) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor;
};

const idOf = (req: Request): string => {
  const parsed = complaintIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, 'Complaint not found.');
  return parsed.data;
};

const managerOf = (req: Request): string => {
  const parsed = userIdSchema.safeParse(req.params.userId);
  if (!parsed.success) throw new AppError(404, 'User not found.');
  return parsed.data;
};

const create = catchAsync(async (req, res) => {
  const data = await Service.createComplaint(actorOf(req), createComplaintBodySchema.parse(req.body));
  sendResponse(res, {
    statusCode: 201,
    success: true,
    message: 'Your complaint has been submitted. Management will review it within 72 hours.',
    data,
  });
});

const mine = catchAsync(async (req, res) => {
  const { data, meta } = await Service.listMine(actorOf(req), listComplaintsQuerySchema.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'Complaints retrieved', data, meta });
});

const all = catchAsync(async (req, res) => {
  const { data, meta } = await Service.listAll(actorOf(req), listComplaintsQuerySchema.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'Complaints retrieved', data, meta });
});

const one = catchAsync(async (req, res) => {
  const data = await Service.getComplaint(actorOf(req), idOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Complaint retrieved', data });
});

const status = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const id = idOf(req);
  const { status: next } = changeStatusBodySchema.parse(req.body);
  const data = await Service.changeStatus(actor, id, next);
  sendResponse(res, { statusCode: 200, success: true, message: 'Complaint status updated', data });
});

const remove = catchAsync(async (req, res) => {
  await Service.deleteComplaint(actorOf(req), idOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Complaint deleted', data: null });
});

const managers = catchAsync(async (req, res) => {
  const data = await Service.listManagers(actorOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Complaint managers retrieved', data });
});

const addManager = catchAsync(async (req, res) => {
  await Service.addManager(actorOf(req), managerOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Complaint manager added', data: null });
});

const removeManager = catchAsync(async (req, res) => {
  await Service.removeManager(actorOf(req), managerOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Complaint manager removed', data: null });
});

export const ComplaintController = { create, mine, all, one, status, remove, managers, addManager, removeManager };
