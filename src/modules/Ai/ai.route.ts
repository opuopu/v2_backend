import { Router } from 'express';
import { requireFeature } from '../../config/features';
import { requireActor } from '../../middlewares/requireActor';
import { AiController } from './ai.controller';

const router = Router();

// T-337: while FEATURE_AI is off every AI route answers 403 with the code FEATURE_OFF.
router.use((_req, _res, next) => {
  try {
    requireFeature('ai');
    next();
  } catch (err) {
    next(err);
  }
});

// T-309 / ADR 0063
router.get('/status', requireActor(), AiController.status);
router.get('/settings', requireActor(), AiController.settings);
router.patch('/settings', requireActor(), AiController.updateSettings);
router.post('/runs', requireActor(), AiController.run);
router.get('/results/:id', requireActor(), AiController.result);
// T-315: the Fiverr Delivered screenshot for the delivery proof check
router.post('/delivery-proof/upload-url', requireActor(), AiController.proofUpload);

export const AiRoutes = router;
