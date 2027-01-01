import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { SyncController } from './sync.controller';

const router = Router();

// ADR 0058: POST /run (the full sync) is gone; only the status sync can be asked for.
router.post('/status-now', requireActor(), SyncController.statusNow);
router.get('/status', requireActor(), SyncController.status);
router.get('/runs', requireActor(), SyncController.runs);
router.put('/fill-delivered-by', requireActor(), SyncController.setFill); // ADR 0151
// Public on purpose: it carries a shared secret instead of a login (see PUBLIC_ROUTES in the route guard test).
router.post('/webhook', SyncController.webhook);

export const SyncRoutes = router;
