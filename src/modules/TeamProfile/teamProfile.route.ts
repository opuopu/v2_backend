import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { TeamProfileController as C } from './teamProfile.controller';

const router = Router();

router.get('/:id/profiles', requireActor(), C.list);
router.post('/:id/profiles', requireActor(), C.add);
router.post('/:id/profiles/move', requireActor(), C.move);
router.delete('/:id/profiles/:profileId', requireActor(), C.remove);

export const TeamProfileRoutes = router;
