import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { DataToolController } from './dataTool.controller';

const router = Router();

router.post('/update-sheet/delete', requireActor(), DataToolController.deleteUpdateSheet);
router.post('/issue-sheet/delete', requireActor(), DataToolController.deleteIssueSheet);

export const DataToolRoutes = router;
