import { Request } from 'express';
import AppError from '../../errors/AppError';
import { paginationQuery } from '../../utils/pagination';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as Service from './announcement.service';
import {
  announcementIdSchema,
  createAnnouncementBodySchema,
  updateAnnouncementBodySchema,
} from './announcement.validation';

const actorOf = (req: Request) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor;
};

const idOf = (req: Request): string => {
  const parsed = announcementIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, 'Announcement not found');
  return parsed.data;
};

const list = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const query = paginationQuery.parse(req.query);
  const { data, meta } = await Service.listAnnouncements(actor, query);
  sendResponse(res, { statusCode: 200, success: true, message: 'Announcements retrieved', data, meta });
});

const get = catchAsync(async (req, res) => {
  const data = await Service.getAnnouncement(actorOf(req), idOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Announcement retrieved', data });
});

const create = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const input = createAnnouncementBodySchema.parse(req.body);
  const data = await Service.createAnnouncement(actor, input);
  sendResponse(res, { statusCode: 201, success: true, message: 'Announcement posted', data });
});

const update = catchAsync(async (req, res) => {
  const actor = actorOf(req);
  const id = idOf(req);
  const input = updateAnnouncementBodySchema.parse(req.body);
  const data = await Service.updateAnnouncement(actor, id, input);
  sendResponse(res, { statusCode: 200, success: true, message: 'Announcement updated', data });
});

const remove = catchAsync(async (req, res) => {
  await Service.deleteAnnouncement(actorOf(req), idOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Announcement deleted', data: null });
});

export const AnnouncementController = { list, get, create, update, remove };
