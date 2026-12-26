import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { ProfileController } from './profile.controller';
import { defaultOpsTeamHandler } from './profile.defaultOpsTeam';

const router = Router();

router.get('/', requireActor(), ProfileController.list);
router.get('/manage', requireActor(), ProfileController.manage);
router.get('/options', requireActor(), ProfileController.options);
router.get('/sheet-name', requireActor(), ProfileController.sheetName);
router.get('/log', requireActor(), ProfileController.log);
router.post('/assign', requireActor(), ProfileController.assign);
// ADR 0122: CSV import and BDT profile access.
router.post('/import', requireActor(), ProfileController.importCsv);
router.get('/access', requireActor(), ProfileController.access);
router.put('/access/:userId', requireActor(), ProfileController.setAccessFor);
router.post('/', requireActor(), ProfileController.create);
router.patch('/:id', requireActor(), ProfileController.update);
// T-292 / ADR 0060 Q3: the profile's default Ops team.
router.patch('/:id/default-ops-team', requireActor(), defaultOpsTeamHandler);
router.get('/:id/delete-check', requireActor(), ProfileController.deleteCheck);
router.delete('/:id', requireActor(), ProfileController.remove);

export const ProfileRoutes = router;
