import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { BdtUpdateController } from './bdtUpdate.controller';

// ADR 0123: BDT's one-way Send update, and the holder side's To send / Sent. ADR 0124: the Updates list and delete.
const router = Router();

router.get('/', requireActor(), BdtUpdateController.list);
router.post('/', requireActor(), BdtUpdateController.send);
router.get('/profile-options', requireActor(), BdtUpdateController.profileOptions);
router.get('/mine', requireActor(), BdtUpdateController.mine);
router.get('/inbox', requireActor(), BdtUpdateController.inbox);
router.get('/profiles', requireActor(), BdtUpdateController.profiles);
router.post('/:id/sent', requireActor(), BdtUpdateController.markSent);
router.delete('/:id', requireActor(), BdtUpdateController.remove);

export const BdtUpdateRoutes = router;
