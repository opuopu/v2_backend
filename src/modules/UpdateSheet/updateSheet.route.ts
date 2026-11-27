import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { UpdateSheetController } from './updateSheet.controller';

const router = Router();

router.get('/', requireActor(), UpdateSheetController.list);
router.post('/', requireActor(), UpdateSheetController.create);
router.get('/:id', requireActor(), UpdateSheetController.getOne);
router.patch('/:id', requireActor(), UpdateSheetController.update);
router.delete('/:id', requireActor(), UpdateSheetController.remove);
router.post('/:id/tl-check', requireActor(), UpdateSheetController.tlCheck);
router.post('/:id/mark-sent', requireActor(), UpdateSheetController.markSent);
router.post('/:id/sales-note', requireActor(), UpdateSheetController.salesNote);
router.get('/:id/activities', requireActor(), UpdateSheetController.activities);
router.post('/:id/activities', requireActor(), UpdateSheetController.comment);

export const UpdateSheetRoutes = router;
