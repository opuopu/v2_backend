import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { DesignationController } from './designation.controller';

const router = Router();

router.get('/', requireActor(), DesignationController.list);
router.post('/', requireActor(), DesignationController.create);
router.put('/order', requireActor(), DesignationController.reorder);
router.patch('/:id', requireActor(), DesignationController.update);

export const DesignationRoutes = router;
