import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { MessageActionController as A } from './messageAction.controller';

// Mounted at /messages.
const router = Router();

router.patch('/:id', requireActor(), A.edit);
router.delete('/:id', requireActor(), A.remove);
router.put('/:id/reactions', requireActor(), A.react);
router.delete('/:id/reactions', requireActor(), A.unreact);
router.put('/:id/pin', requireActor(), A.pin);
router.delete('/:id/pin', requireActor(), A.unpin);

export const MessageActionRoutes = router;
