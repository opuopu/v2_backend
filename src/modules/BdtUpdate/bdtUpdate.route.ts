import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { BdtUpdateController } from './bdtUpdate.controller';

// ADR 0123: BDT's one-way Send update, and the holder side's To send / Sent.
const router = Router();

router.post('/', requireActor(), BdtUpdateController.send);
router.get('/mine', requireActor(), BdtUpdateController.mine);
router.get('/inbox', requireActor(), BdtUpdateController.inbox);
router.get('/profiles', requireActor(), BdtUpdateController.profiles);
router.post('/:id/sent', requireActor(), BdtUpdateController.markSent);

export const BdtUpdateRoutes = router;
