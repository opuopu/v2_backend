import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { WorkController as C } from './work.controller';
import { markClientUpdatedHandler } from './work.clientUpdate';
import { assignHandler, assignListHandler } from './work.assign';
import { addHelperHandler, listHelpersHandler, removeHelperHandler } from './work.helpers';
import { addOrderHandler } from './work.orderSync';
import { boardHandler, moveStageHandler } from './work.stage';
import { qcListHandler, qcPassHandler, sendBackHandler, submitQcHandler } from './work.qc';
import { projectOrdersHandler } from './work.orderView';
import { askSalesHandler, searchGroupsHandler } from './work.search';
import { askSalesOrderHandler, escalateSalesHandler, needsAttentionHandler } from './work.attention';
import { myTasksHandler, opsDeskHandler, salesDeskHandler, workStageHandler } from './work.desk';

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
// ADR 0058: import from KAM and fill blanks from KAM.
router.get('/kam-import', requireActor(), C.kamImportSearch);
router.post('/kam-import', requireActor(), C.kamImport);
// T-270 / ADR 0060: "Add order to project" on the import card.
router.post('/kam-import/order', requireActor(), addOrderHandler);
router.post('/projects/:id/kam-fill', requireActor(), C.kamFill);
router.get('/projects', requireActor(), C.projects);
router.get('/search', requireActor(), C.search);
// T-280 / ADR 0060: search in four groups, and Ask Sales to add (Ops).
router.get('/search/groups', requireActor(), searchGroupsHandler);
router.post('/search/ask-sales', requireActor(), askSalesHandler);
router.get('/projects/:id', requireActor(), C.project);
router.get('/projects/:id/history', requireActor(), C.history);
router.get('/projects/:id/changes', requireActor(), C.changes);
router.get('/projects/:id/log', requireActor(), C.log);
// T-272 / ADR 0060 §2.6: the project's orders.
router.get('/projects/:id/orders', requireActor(), projectOrdersHandler);
// T-292 / ADR 0060 §6.3: assign and reassign an order.
router.get('/orders/:id/assign-list', requireActor(), assignListHandler);
router.post('/orders/:id/assign', requireActor(), assignHandler);
// T-295 / ADR 0060 §6.5: the Ops board and a Lead's move of a card.
router.get('/board', requireActor(), boardHandler);
router.post('/orders/:id/stage', requireActor(), moveStageHandler);
// T-296 / ADR 0060 §6: Submit for QC, QC pass, Send back, and the Lead's QC list.
router.get('/qc', requireActor(), qcListHandler);
router.post('/orders/:id/submit-qc', requireActor(), submitQcHandler);
router.post('/orders/:id/qc-pass', requireActor(), qcPassHandler);
router.post('/orders/:id/send-back', requireActor(), sendBackHandler);
// T-298 / ADR 0060 §6.2: Needs attention, Escalate to Sales Lead, Ask Sales on an order.
router.get('/needs-attention', requireActor(), needsAttentionHandler);
router.post('/orders/:id/escalate-sales', requireActor(), escalateSalesHandler);
router.post('/orders/:id/ask-sales', requireActor(), askSalesOrderHandler);
// T-299 / ADR 0060 §6, C8: Ops desk, My tasks, Sales desk Home and the Project panel's Work stage (read-only).
router.get('/ops-desk', requireActor(), opsDeskHandler);
router.get('/my-tasks', requireActor(), myTasksHandler);
router.get('/sales-desk', requireActor(), salesDeskHandler);
router.get('/projects/:id/work-stage', requireActor(), workStageHandler);
// T-293 / ADR 0060 §6.4: project helpers.
router.get('/projects/:id/helpers', requireActor(), listHelpersHandler);
router.post('/projects/:id/helpers', requireActor(), addHelperHandler);
router.delete('/projects/:id/helpers/:userId', requireActor(), removeHelperHandler);
// T-170 / ADR 0035: sync status, change team (ADR 0058 removed the manual full sync and refresh).
router.get('/sync-status', requireActor(), C.syncStatus);
router.get('/team-choices', requireActor(), C.teamChoices);
router.patch('/projects/:id/team', requireActor(), C.changeTeam);
router.post('/projects/:id/items', requireActor(), C.post);
router.post('/projects/:id/quick', requireActor(), C.quick);
router.post('/projects/:id/close', requireActor(), C.close);
// T-310 / ADR 0063: Mark client updated (Sales of the profile).
router.post('/projects/:id/client-updated', requireActor(), markClientUpdatedHandler);
// T-160: issues and meetings from the project.
router.get('/issues', requireActor(), C.issues);
router.get('/meetings', requireActor(), C.meetings);
router.post('/projects/:id/issues', requireActor(), C.raiseIssue);
router.get('/projects/:id/people', requireActor(), C.people);
router.post('/projects/:id/meetings', requireActor(), C.scheduleMeeting);
router.patch('/meetings/:id', requireActor(), C.changeMeeting);
router.post('/items/:id/status', requireActor(), C.status);
router.post('/items/:id/take-over', requireActor(), C.takeOver);
router.post('/items/:id/undo', requireActor(), C.undo);
router.post('/items/:id/cancel', requireActor(), C.cancel);

export const WorkRoutes = router;
