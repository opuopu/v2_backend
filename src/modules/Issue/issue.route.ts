import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { IssueController } from './issue.controller';

const router = Router();

router.get('/', requireActor(), IssueController.list);
router.get('/summary', requireActor(), IssueController.summary);
router.get('/autofill', requireActor(), IssueController.lookup);
router.post('/', requireActor(), IssueController.create);
// ADR 0128: raise an issue for a project that is not in the portal, then route it to a team and members.
router.get('/raise-options', requireActor(), IssueController.raiseOptions);
router.post('/without-project', requireActor(), IssueController.raiseWithoutProject);
router.post('/:id/team', requireActor(), IssueController.assignTeam);
router.post('/:id/members', requireActor(), IssueController.assignMembers);
router.get('/:id', requireActor(), IssueController.get);
router.patch('/:id', requireActor(), IssueController.update);
router.post('/:id/status', requireActor(), IssueController.status);
router.get('/:id/activities', requireActor(), IssueController.activities);
router.post('/:id/comments', requireActor(), IssueController.comment);

export const IssueRoutes = router;
