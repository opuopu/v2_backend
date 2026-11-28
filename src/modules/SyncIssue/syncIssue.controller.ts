import { Request } from 'express';
import { z } from 'zod';
import AppError from '../../errors/AppError';
import { paginationQuery } from '../../utils/pagination';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as Service from './syncIssue.service';

const query = paginationQuery.extend({
  resolved: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  reason: z
    .enum(['DUPLICATE_ORDER_NUMBER', 'UNKNOWN_TEAM', 'UNKNOWN_EMPLOYEE', 'MISSING_REQUIRED_VALUE', 'BAD_VALUE', 'MISSING_INSTRUCTION_SHEET', 'BAD_AMOUNT'])
    .optional(),
  // `main` is the three problems the Sheet problems tab shows; `other` is everything else.
  scope: z.enum(['main', 'other']).optional(),
});

const context = (req: Request) => {
  if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
  return { actor: req.actor, tree: req.orgTree };
};

const list = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const { data, meta } = await Service.listSyncIssues(actor, tree, query.parse(req.query));
  sendResponse(res, { statusCode: 200, success: true, message: 'Sync issues retrieved', data, meta });
});

const unmappedTeams = catchAsync(async (req, res) => {
  const { actor, tree } = context(req);
  const data = await Service.listUnmappedTeams(actor, tree);
  sendResponse(res, { statusCode: 200, success: true, message: 'Unmapped team names retrieved', data });
});

export const SyncIssueController = { list, unmappedTeams };
