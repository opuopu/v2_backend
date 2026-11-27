import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { NotificationController } from './notification.controller';

const router = Router();

router.get('/', requireActor(), NotificationController.list);
router.post('/read-all', requireActor(), NotificationController.readAll);
router.post('/:id/read', requireActor(), NotificationController.read);

export const NotificationRoutes = router;
