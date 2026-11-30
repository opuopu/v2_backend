import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { PushController } from './push.controller';

const router = Router();

router.get('/public-key', requireActor(), PushController.publicKey);
router.get('/subscriptions', requireActor(), PushController.devices);
router.post('/subscriptions', requireActor(), PushController.subscribe);
router.delete('/subscriptions', requireActor(), PushController.unsubscribe);
router.delete('/subscriptions/:id', requireActor(), PushController.removeDevice);

export const PushRoutes = router;
