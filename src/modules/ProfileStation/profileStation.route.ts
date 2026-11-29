import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { ProfileStationController as C } from './profileStation.controller';

const router = Router();

router.get('/teams', requireActor(), C.teams);
router.get('/', requireActor(), C.board);
router.post('/', requireActor(), C.create);
router.patch('/profiles/:id', requireActor(), C.place);
router.patch('/:id', requireActor(), C.update);
router.delete('/:id', requireActor(), C.remove);

export const ProfileStationRoutes = router;
