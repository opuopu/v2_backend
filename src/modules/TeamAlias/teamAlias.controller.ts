import { Request } from 'express';
import AppError from '../../errors/AppError';
import { paginationQuery } from '../../utils/pagination';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as Service from './teamAlias.service';
import { aliasIdSchema, createAliasBodySchema, updateAliasBodySchema } from './teamAlias.validation';

const context = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

const idOf = (req: Request): string => {
  const parsed = aliasIdSchema.safeParse(req.params.id);
  if (!parsed.success) throw new AppError(404, 'Mapping not found');
  return parsed.data;
};

const list = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const { data, meta } = await Service.listAliases(actor, tree, paginationQuery.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'Team names retrieved', data, meta });
});

const create = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const data = await Service.createAlias(actor, tree, createAliasBodySchema.parse(req.body));
  sendResponse(res, { statusCode: 201, success: true, message: 'Team name mapped', data });
});

const update = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const data = await Service.updateAlias(actor, tree, idOf(req), updateAliasBodySchema.parse(req.body));
  sendResponse(res, { statusCode: 200, success: true, message: 'Mapping changed', data });
});

const remove = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  await Service.deleteAlias(actor, tree, idOf(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Mapping removed', data: null });
});

export const TeamAliasController = { list, create, update, remove };
