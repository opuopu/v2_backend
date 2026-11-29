import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { ProjectController } from './project.controller';

const router = Router();

router.get('/', requireActor(), ProjectController.list);
router.get('/counts', requireActor(), ProjectController.counts);
router.get('/find', requireActor(), ProjectController.find);
router.post('/client-group', requireActor(), ProjectController.clientGroup);
router.get('/:id', requireActor(), ProjectController.get);
router.put('/:id/assignees/:userId', requireActor(), ProjectController.assign);
router.delete('/:id/assignees/:userId', requireActor(), ProjectController.unassign);

export const ProjectRoutes = router;
