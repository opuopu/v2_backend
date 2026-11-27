import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { SyncIssueController } from './syncIssue.controller';

const router = Router();

router.get('/', requireActor(), SyncIssueController.list);
router.get('/unmapped-teams', requireActor(), SyncIssueController.unmappedTeams);

export const SyncIssueRoutes = router;
