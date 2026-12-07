import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { TICKET_NOT_FOUND } from './ticket.constant';
import { BAD_HOURS, getTicketHours, requireHoursEditor, updateHoursBodySchema, updateTicketHours } from './ticket.hours';
import * as TicketService from './ticket.service';
import { ticketIdSchema } from './ticket.validation';

const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

const idOf = (raw: unknown, notFound: string): string => {
  const id = ticketIdSchema.safeParse(raw);
  if (!id.success) throw new AppError(404, notFound);
  return id.data;
};

const forProject = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const data = await TicketService.listForProject(actor, tree, idOf(req.params.projectId, 'Project not found'));
  sendResponse(res, { statusCode: 200, success: true, message: 'Open tickets', data });
});

const mine = catchAsync(async (req, res) => {
  const { actor } = caller(req);
  const data = await TicketService.listMine(actor);
  sendResponse(res, { statusCode: 200, success: true, message: 'Open tickets', data });
});

const resolve = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const data = await TicketService.resolve(actor, tree, idOf(req.params.id, TICKET_NOT_FOUND));
  sendResponse(res, { statusCode: 200, success: true, message: 'Ticket closed', data });
});

const hours = catchAsync(async (req, res) => {
  const { actor } = caller(req);
  const data = await getTicketHours(actor);
  sendResponse(res, { statusCode: 200, success: true, message: 'Ticket hours', data });
});

const updateHours = catchAsync(async (req, res) => {
  const { actor } = caller(req);
  // The role is checked before the body, so a refused caller learns nothing about the keys.
  requireHoursEditor(actor);
  const body = updateHoursBodySchema.safeParse(req.body);
  if (!body.success) throw new AppError(400, BAD_HOURS);
  const data = await updateTicketHours(actor, body.data);
  sendResponse(res, { statusCode: 200, success: true, message: 'Ticket hours saved', data });
});

export const TicketController = { forProject, mine, resolve, hours, updateHours };
