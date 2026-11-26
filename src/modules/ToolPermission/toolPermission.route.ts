import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { ToolPermissionController } from './toolPermission.controller';

const router = Router();

router.get('/:userId', requireActor(), ToolPermissionController.list);
router.put('/:userId/:permission', requireActor(), ToolPermissionController.grant);
router.delete('/:userId/:permission', requireActor(), ToolPermissionController.revoke);

export const ToolPermissionRoutes = router;
