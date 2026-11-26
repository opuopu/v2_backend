import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { MembershipController } from './membership.controller';

const router = Router();

router.get('/candidates', requireActor(), MembershipController.candidates);
router.post('/', requireActor(), MembershipController.add);
router.patch('/:id', requireActor(), MembershipController.changePosition);
router.delete('/:id', requireActor(), MembershipController.remove);
router.post('/:id/move', requireActor(), MembershipController.move);

export const MembershipRoutes = router;
