import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { ShiftController } from './shift.controller';

const router = Router();

router.get('/', requireActor(), ShiftController.list);
router.post('/', requireActor(), ShiftController.create);
router.get('/session', requireActor(), ShiftController.mySession);
router.get('/session/start', requireActor(), ShiftController.startData);
router.post('/session', requireActor(), ShiftController.start);
router.post('/session/holds', requireActor(), ShiftController.addProfile);
router.delete('/session/holds/:profileId', requireActor(), ShiftController.releaseProfile);
router.post('/session/end', requireActor(), ShiftController.end);
// T-277
router.post('/holds/:profileId/take-over', requireActor(), ShiftController.takeOver);
router.post('/holds/:profileId/release', requireActor(), ShiftController.leadRelease);
router.post('/holds/:profileId/give', requireActor(), ShiftController.leadGive);
router.post('/holds/:profileId/temporary', requireActor(), ShiftController.leadTemporary);
router.get('/live', requireActor(), ShiftController.live);
// ADR 0102 §8
router.get('/profile-search', requireActor(), ShiftController.profileSearch);
// T-331
router.post('/session/start-with-profiles', requireActor(), ShiftController.startWithProfiles);
// T-278
router.get('/nobody-holding', requireActor(), ShiftController.nobodyHolding);
router.get('/allows/:userId', requireActor(), ShiftController.listAllows);
router.post('/allows/:userId', requireActor(), ShiftController.addAllow);
router.delete('/allows/:userId/:profileId', requireActor(), ShiftController.removeAllow);
router.patch('/:id', requireActor(), ShiftController.update);

export const ShiftRoutes = router;
