import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { AnnouncementController } from './announcement.controller';

const router = Router();

router.get('/', requireActor(), AnnouncementController.list);
router.get('/:id', requireActor(), AnnouncementController.get);
router.post('/', requireActor(), AnnouncementController.create);
router.patch('/:id', requireActor(), AnnouncementController.update);
router.delete('/:id', requireActor(), AnnouncementController.remove);

export const AnnouncementRoutes = router;
