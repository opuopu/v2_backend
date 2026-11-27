import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { QueueController } from './queue.controller';

const router = Router();

router.get('/', requireActor(), QueueController.list);
router.post('/', requireActor(), QueueController.create);
router.get('/pending-count', requireActor(), QueueController.pending);
router.post('/validate-profile', requireActor(), QueueController.validateProfile);
router.patch('/:id', requireActor(), QueueController.update);
router.delete('/:id', requireActor(), QueueController.remove);
router.post('/:id/links', requireActor(), QueueController.links);

export const QueueRoutes = router;
