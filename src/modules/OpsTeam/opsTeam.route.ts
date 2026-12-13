import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { OpsTeamController as C } from './opsTeam.controller';

// T-297 / ADR 0060 §4: the Lead's backup and Off today. Every rule is checked in the service.
const router = Router();

router.get('/backup/today', requireActor(), C.myBackup);
router.get('/:teamId/backups', requireActor(), C.listBackups);
router.post('/:teamId/backups', requireActor(), C.saveBackup);
router.delete('/:teamId/backups/:id', requireActor(), C.removeBackup);
router.get('/:teamId/off-today', requireActor(), C.listOffToday);
router.put('/:teamId/off-today/:userId', requireActor(), C.setOffToday);

export const OpsTeamRoutes = router;
