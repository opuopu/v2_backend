import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { MessageActionController as A } from './messageAction.controller';

// Mounted at /messages.
const router = Router();

router.post('/hide', requireActor(), A.hide);
router.patch('/:id', requireActor(), A.edit);
router.delete('/:id', requireActor(), A.remove);
router.get('/:id/edits', requireActor(), A.edits);
router.get('/:id/link-preview', requireActor(), A.linkPreview);
router.post('/:id/forward', requireActor(), A.forward);
router.put('/:id/star', requireActor(), A.star);
router.delete('/:id/star', requireActor(), A.unstar);
router.put('/:id/reactions', requireActor(), A.react);
router.delete('/:id/reactions', requireActor(), A.unreact);
router.put('/:id/pin', requireActor(), A.pin);
router.delete('/:id/pin', requireActor(), A.unpin);

export const MessageActionRoutes = router;
