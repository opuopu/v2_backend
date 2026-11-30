import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { ProfileController } from './profile.controller';

const router = Router();

router.get('/', requireActor(), ProfileController.list);
router.get('/manage', requireActor(), ProfileController.manage);
router.get('/log', requireActor(), ProfileController.log);
router.post('/assign', requireActor(), ProfileController.assign);
router.post('/', requireActor(), ProfileController.create);
router.patch('/:id', requireActor(), ProfileController.update);
router.delete('/:id', requireActor(), ProfileController.remove);

export const ProfileRoutes = router;
