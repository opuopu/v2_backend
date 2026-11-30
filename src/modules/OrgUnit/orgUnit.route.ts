import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { OrgUnitController } from './orgUnit.controller';

const router = Router();

router.get('/tree', requireActor(), OrgUnitController.tree);
router.get('/team', requireActor(), OrgUnitController.team);
router.post('/', requireActor(), OrgUnitController.create);
router.post('/teams', requireActor(), OrgUnitController.createTeam);
router.patch('/:id', requireActor(), OrgUnitController.rename);
router.patch('/:id/lead', requireActor(), OrgUnitController.changeLead);
router.post('/:id/close', requireActor(), OrgUnitController.close);

export const OrgUnitRoutes = router;
