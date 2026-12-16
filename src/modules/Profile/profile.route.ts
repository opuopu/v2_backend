import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { ProfileController } from './profile.controller';
import { defaultOpsTeamHandler } from './profile.defaultOpsTeam';

const router = Router();

router.get('/', requireActor(), ProfileController.list);
router.get('/manage', requireActor(), ProfileController.manage);
router.get('/options', requireActor(), ProfileController.options);
router.get('/log', requireActor(), ProfileController.log);
router.post('/assign', requireActor(), ProfileController.assign);
router.post('/', requireActor(), ProfileController.create);
router.patch('/:id', requireActor(), ProfileController.update);
// T-292 / ADR 0060 Q3: the profile's default Ops team.
router.patch('/:id/default-ops-team', requireActor(), defaultOpsTeamHandler);
router.delete('/:id', requireActor(), ProfileController.remove);

export const ProfileRoutes = router;
