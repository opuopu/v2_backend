import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { UserController } from './user.controller';
import { UserPhotoController } from './userPhoto.controller';
import { UserSettingsController } from './userSettings.controller';

const router = Router();

router.get('/', requireActor(), UserController.list);
// The caller's own profile photo. Declared before the "/:id" routes.
router.get('/me/photo', requireActor(), UserPhotoController.get);
router.put('/me/photo', requireActor(), UserPhotoController.set);
router.delete('/me/photo', requireActor(), UserPhotoController.remove);
router.get('/me/settings', requireActor(), UserSettingsController.get);
router.patch('/me/privacy-settings', requireActor(), UserSettingsController.privacy);
router.patch('/me/notification-settings', requireActor(), UserSettingsController.notifications);
router.post('/:id/block', requireActor(), UserController.block);
router.post('/:id/unblock', requireActor(), UserController.unblock);
router.post('/:id/restore', requireActor(), UserController.restore);
router.delete('/:id', requireActor(), UserController.remove);

export const UserRoutes = router;
