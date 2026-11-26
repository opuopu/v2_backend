import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { AuditLogController } from './auditLog.controller';

const router = Router();

// Read only. There is deliberately no route that changes or deletes a row.
router.get('/', requireActor(), AuditLogController.list);

export const AuditLogRoutes = router;
