import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { ProfileController } from './profile.controller';

const router = Router();

router.get('/', requireActor(), ProfileController.list);
router.post('/', requireActor(), ProfileController.create);
router.patch('/:id', requireActor(), ProfileController.update);

export const ProfileRoutes = router;
