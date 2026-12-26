import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { BdtUpdateController } from './bdtUpdate.controller';

// ADR 0123: BDT's one-way Send update. ADR 0124: the Updates list and delete. ADR 0125: the list serves the holders too.
const router = Router();

router.get('/', requireActor(), BdtUpdateController.list);
router.post('/', requireActor(), BdtUpdateController.send);
router.get('/profile-options', requireActor(), BdtUpdateController.profileOptions);
router.get('/profiles', requireActor(), BdtUpdateController.profiles);
router.post('/:id/sent', requireActor(), BdtUpdateController.markSent);
router.delete('/:id', requireActor(), BdtUpdateController.remove);

export const BdtUpdateRoutes = router;
