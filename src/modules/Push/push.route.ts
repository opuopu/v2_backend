import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { PushController } from './push.controller';

const router = Router();

router.get('/public-key', requireActor(), PushController.publicKey);
router.post('/subscriptions', requireActor(), PushController.subscribe);
router.delete('/subscriptions', requireActor(), PushController.unsubscribe);

export const PushRoutes = router;
