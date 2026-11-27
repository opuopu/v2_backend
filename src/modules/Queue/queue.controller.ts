import { Request } from 'express';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as Service from './queue.service';
import {
  listQueuesQuerySchema,
  queueBodySchema,
  queueIdSchema,
  submitLinksBodySchema,
  validateProfileBodySchema,
} from './queue.validation';

const caller = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

const idOf = (req: Request): string => {
  const parsed = queueIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, 'Queue not found.');
  return parsed.data;
};

const list = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const { data, meta } = await Service.listQueues(actor, tree, listQueuesQuerySchema.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'Queues retrieved', data, meta });
});

const create = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const data = await Service.createQueue(actor, tree, queueBodySchema.parse(req.body));
  sendResponse(res, { statusCode: 201, success: true, message: 'Queue created', data });
});

const update = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const id = idOf(req);
  const data = await Service.updateQueue(actor, tree, id, queueBodySchema.parse(req.body));
  sendResponse(res, { statusCode: 200, success: true, message: 'Queue updated', data });
});

const remove = catchAsync(async (req, res) => {
  const { actor } = caller(req);
  await Service.deleteQueue(actor, idOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Queue deleted', data: null });
});

const links = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const id = idOf(req);
  const body = submitLinksBodySchema.parse(req.body);
  const data = await Service.submitLinks(actor, tree, id, body.links);
  sendResponse(res, { statusCode: 200, success: true, message: 'Links submitted and queue marked as Given', data });
});

const pending = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const count = await Service.pendingCount(actor, tree);
  sendResponse(res, { statusCode: 200, success: true, message: 'Pending count', data: { count } });
});

const validateProfile = catchAsync(async (req, res) => {
  const { actor, tree } = caller(req);
  const { value } = validateProfileBodySchema.parse(req.body);
  const data = await Service.validateProfile(actor, tree, value);
  sendResponse(res, { statusCode: 200, success: true, message: 'Profile verified', data });
});

export const QueueController = { list, create, update, remove, links, pending, validateProfile };
