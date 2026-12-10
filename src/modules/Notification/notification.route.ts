import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { NotificationController } from './notification.controller';

const router = Router();

router.get('/', requireActor(), NotificationController.list);
router.get('/unread-count', requireActor(), NotificationController.count);
router.get('/urgent-count', requireActor(), NotificationController.urgent);
router.get('/system', requireActor(), NotificationController.system);
router.post('/read-all', requireActor(), NotificationController.readAll);
router.post('/read-item', requireActor(), NotificationController.readItem);
router.post('/read-event/:eventId', requireActor(), NotificationController.readEvent);
router.post('/seen', requireActor(), NotificationController.seen);
router.get('/mutes', requireActor(), NotificationController.mutes);
router.put('/mutes/:projectId', requireActor(), NotificationController.mute);
router.delete('/mutes/:projectId', requireActor(), NotificationController.unmute);
router.get('/settings/waiting', requireActor(), NotificationController.getWaiting);
router.patch('/settings/waiting', requireActor(), NotificationController.setWaiting);
router.post('/:id/read', requireActor(), NotificationController.read);

export const NotificationRoutes = router;
