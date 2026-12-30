import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { DirectClientController as C } from './directClient.controller';

// ADR 0140: mounted at /direct-clients. Fixed paths come before /:id.
const router = Router();
const id = ':id([0-9a-fA-F-]{36})';

router.get('/me', requireActor(), C.me);
router.get('/unread', requireActor(), C.unread);
router.get('/filters', requireActor(), C.filters);
router.post('/check-number', requireActor(), C.checkNumber);
router.get('/options/ops-managers', requireActor(), C.optOpsManagers);
router.get('/options/teams', requireActor(), C.optTeams);
router.get('/options/sales-teams', requireActor(), C.optSalesTeams);
router.get('/options/people', requireActor(), C.optPeople);
router.get('/chats', requireActor(), C.chats);
router.get('/templates', requireActor(), C.templates);
router.get('/limits', requireActor(), C.limits);
router.get('/access/filters', requireActor(), C.accessFilters);
router.get('/access/all', requireActor(), C.accessAll);
router.get('/access', requireActor(), C.access);
router.put('/access', requireActor(), C.putAccess);
router.get('/automation', requireActor(), C.automation);
router.put('/automation', requireActor(), C.putAutomation);
router.get('/audit', requireActor(), C.audit);
router.post('/messages/:messageId/retry', requireActor(), C.retry);

router.get('/', requireActor(), C.list);
router.post('/', requireActor(), C.create);
router.get(`/${id}`, requireActor(), C.get);
router.patch(`/${id}`, requireActor(), C.patch);
router.post(`/${id}/archive`, requireActor(), C.archive);
router.post(`/${id}/unarchive`, requireActor(), C.unarchive);
router.get(`/${id}/people`, requireActor(), C.getPeople);
router.put(`/${id}/people`, requireActor(), C.putPeople);
router.get(`/${id}/people-panel`, requireActor(), C.getPanel);
router.get(`/${id}/people-panel/options`, requireActor(), C.panelOptions);
router.put(`/${id}/people-panel`, requireActor(), C.putPanel);
router.get(`/${id}/chat`, requireActor(), C.header);
router.get(`/${id}/messages`, requireActor(), C.messages);
router.post(`/${id}/messages`, requireActor(), C.send);
router.post(`/${id}/messages/template`, requireActor(), C.sendTemplate);
router.post(`/${id}/read`, requireActor(), C.read);
router.post(`/${id}/attachments/presign`, requireActor(), C.presign);

export const DirectClientRoutes = router;
