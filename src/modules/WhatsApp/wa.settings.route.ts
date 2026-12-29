import { Router } from 'express';
import { isSuperAdmin } from '../../authz/rules';
import { authorize, requireActor } from '../../middlewares/requireActor';
import { WaSettingsController as C } from './wa.settings.controller';

// ADR 0140 §11: Settings › WhatsApp, Super Admin only. The public webhook is mounted in app.ts (wa.webhook.ts).

const router = Router();
const sa = [requireActor(), authorize((a) => isSuperAdmin(a))];

router.get('/settings', ...sa, C.get);
router.put('/settings', ...sa, C.put);
router.post('/settings/verify-token', ...sa, C.verifyToken);
router.post('/settings/test', ...sa, C.test);
router.post('/templates/sync', ...sa, C.syncTemplates);
router.post('/test-message', ...sa, C.testMessage);

export const WhatsAppRoutes = router;
