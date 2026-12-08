import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { AiController } from './ai.controller';

const router = Router();

// T-309 / ADR 0063
router.get('/status', requireActor(), AiController.status);
router.get('/settings', requireActor(), AiController.settings);
router.patch('/settings', requireActor(), AiController.updateSettings);
router.post('/runs', requireActor(), AiController.run);
router.get('/results/:id', requireActor(), AiController.result);
// T-315: the Fiverr Delivered screenshot for the delivery proof check
router.post('/delivery-proof/upload-url', requireActor(), AiController.proofUpload);

export const AiRoutes = router;
