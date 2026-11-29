import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { SheetSourceController } from './sheetSource.controller';

const router = Router();

router.get('/', requireActor(), SheetSourceController.list);
router.post('/', requireActor(), SheetSourceController.create);
router.post('/older', requireActor(), SheetSourceController.createOlder);
router.post('/:id/sync', requireActor(), SheetSourceController.syncOlder);

export const SheetSourceRoutes = router;
