import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { StationController } from './station.controller';

const router = Router();

router.get('/', requireActor(), StationController.list);
router.post('/', requireActor(), StationController.create);
router.delete('/', requireActor(), StationController.removeAll);
router.post('/validate-profiles', requireActor(), StationController.validateProfiles);
router.patch('/:id', requireActor(), StationController.update);
router.delete('/:id', requireActor(), StationController.remove);
router.post('/:id/join', requireActor(), StationController.join);
router.post('/:id/leave', requireActor(), StationController.leave);

export const StationRoutes = router;
