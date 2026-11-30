import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { WorkController as C } from './work.controller';

// ADR 0033: My Work v2.
const router = Router();

router.get('/counts', requireActor(), C.counts);
router.get('/tab-counts', requireActor(), C.tabCounts);
router.get('/me', requireActor(), C.me);
router.get('/quick-phrases', requireActor(), C.phrases);
router.get('/queue', requireActor(), C.queue);
router.get('/open-projects', requireActor(), C.openProjects);
router.get('/maintenance/options', requireActor(), C.maintenanceOptions);
router.get('/maintenance/lookup', requireActor(), C.maintenanceLookup);
router.post('/maintenance', requireActor(), C.maintenanceCreate);
router.get('/projects', requireActor(), C.projects);
router.get('/search', requireActor(), C.search);
router.get('/projects/:id', requireActor(), C.project);
router.get('/projects/:id/history', requireActor(), C.history);
router.get('/projects/:id/changes', requireActor(), C.changes);
router.get('/projects/:id/log', requireActor(), C.log);
// T-170 / ADR 0035: refresh, sync status, change team.
router.post('/sync', requireActor(), C.sync);
router.get('/sync-status', requireActor(), C.syncStatus);
router.get('/team-choices', requireActor(), C.teamChoices);
router.post('/projects/:id/refresh', requireActor(), C.refresh);
router.patch('/projects/:id/team', requireActor(), C.changeTeam);
router.post('/projects/:id/items', requireActor(), C.post);
router.post('/projects/:id/quick', requireActor(), C.quick);
router.post('/projects/:id/close', requireActor(), C.close);
// T-160: issues and meetings from the project.
router.get('/issues', requireActor(), C.issues);
router.get('/meetings', requireActor(), C.meetings);
router.post('/projects/:id/issues', requireActor(), C.raiseIssue);
router.post('/projects/:id/meetings', requireActor(), C.scheduleMeeting);
router.patch('/meetings/:id', requireActor(), C.changeMeeting);
router.post('/items/:id/status', requireActor(), C.status);
router.post('/items/:id/take-over', requireActor(), C.takeOver);
router.post('/items/:id/undo', requireActor(), C.undo);
router.post('/items/:id/cancel', requireActor(), C.cancel);

export const WorkRoutes = router;
