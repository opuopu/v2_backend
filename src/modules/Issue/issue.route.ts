import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { IssueController } from './issue.controller';

const router = Router();

router.get('/', requireActor(), IssueController.list);
router.get('/summary', requireActor(), IssueController.summary);
router.get('/autofill', requireActor(), IssueController.lookup);
router.post('/', requireActor(), IssueController.create);
router.get('/:id', requireActor(), IssueController.get);
router.patch('/:id', requireActor(), IssueController.update);
router.post('/:id/status', requireActor(), IssueController.status);
router.get('/:id/activities', requireActor(), IssueController.activities);
router.post('/:id/comments', requireActor(), IssueController.comment);

export const IssueRoutes = router;
