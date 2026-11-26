import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { UserController } from './user.controller';

const router = Router();

router.get('/', requireActor(), UserController.list);
router.post('/:id/block', requireActor(), UserController.block);
router.post('/:id/unblock', requireActor(), UserController.unblock);
router.post('/:id/restore', requireActor(), UserController.restore);
router.delete('/:id', requireActor(), UserController.remove);

export const UserRoutes = router;
