import { Router } from 'express';
import { z } from 'zod';
import AppError from '../../errors/AppError';
import { requireActor } from '../../middlewares/requireActor';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { listTeamActivity } from './teamActivity.service';

const querySchema = z.object({
  teamId: z.string().uuid(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).optional(),
});

const router = Router();

router.get(
  '/team-activity',
  requireActor(),
  catchAsync(async (req, res) => {
    if (!req.actor || !req.orgTree) throw new AppError(401, 'You are not logged in');
    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) throw new AppError(400, 'A valid team is required');
    const { data, meta } = await listTeamActivity(req.actor, req.orgTree, parsed.data);
    sendResponse(res, { statusCode: 200, success: true, message: 'Team activity', data, meta });
  }),
);

export const TeamActivityRoutes = router;
