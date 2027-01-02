import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { listPinsHandler, pinHandler, unpinHandler } from './pin.controller';

// ADR 0156: the caller's pinned chats on the Messages page.
const router = Router();

router.get('/', requireActor(), listPinsHandler);
router.put('/:projectId', requireActor(), pinHandler);
router.delete('/:projectId', requireActor(), unpinHandler);

export const PinRoutes = router;
