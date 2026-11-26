import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { InviteController } from './invite.controller';

// New people join only by invite; there is no self-registration route (ORG-07).
const router = Router();

router.post('/', requireActor(), InviteController.create);
router.post('/accept', InviteController.accept);

export const InviteRoutes = router;
