import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { ComplaintController } from './complaint.controller';

const router = Router();

router.post('/', requireActor(), ComplaintController.create);
router.get('/', requireActor(), ComplaintController.all);
router.get('/me', requireActor(), ComplaintController.mine);
router.get('/managers', requireActor(), ComplaintController.managers);
router.put('/managers/:userId', requireActor(), ComplaintController.addManager);
router.delete('/managers/:userId', requireActor(), ComplaintController.removeManager);
router.get('/:id', requireActor(), ComplaintController.one);
router.patch('/:id/status', requireActor(), ComplaintController.status);
router.delete('/:id', requireActor(), ComplaintController.remove);

export const ComplaintRoutes = router;
