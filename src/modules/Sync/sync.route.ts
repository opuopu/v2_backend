import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { SyncController } from './sync.controller';

const router = Router();

router.post('/run', requireActor(), SyncController.run);
router.get('/status', requireActor(), SyncController.status);
router.get('/runs', requireActor(), SyncController.runs);
// Public on purpose: it carries a shared secret instead of a login (see PUBLIC_ROUTES in the route guard test).
router.post('/webhook', SyncController.webhook);

export const SyncRoutes = router;
