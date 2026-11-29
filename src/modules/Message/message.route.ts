import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { MessageController as M } from './message.controller';
import { MessageActionController as A } from './messageAction.controller';

// Mounted at /conversations next to the conversation routes.
const router = Router();

router.get('/:id/messages', requireActor(), M.list);
router.post('/:id/messages', requireActor(), M.send);
router.post('/:id/read', requireActor(), M.read);
router.post('/:id/unread', requireActor(), M.markUnread);
router.post('/:id/typing', requireActor(), M.typing);
router.get('/:id/presence', requireActor(), M.presence);
router.get('/:id/pins', requireActor(), A.pins);
router.get('/:id/shared', requireActor(), M.shared);
router.get('/:id/stars', requireActor(), M.stars);

export const MessageRoutes = router;
