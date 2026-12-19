import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { addTaskHandler, confirmChecklistHandler, getChecklistHandler, removeTaskHandler, setTaskDoneHandler } from './flow.checklist';
import { deleteOrderFileHandler, getOrderFilesHandler, putOrderFileHandler } from './flow.files';
import { createProjectTypeHandler, listProjectTypesHandler, switchOffProjectTypeHandler, updateProjectTypeHandler } from './flow.projectTypes';
import { getRestrictedWordsHandler, setRestrictedWordsHandler } from './flow.words';

// ADR 0102 (T-382): checklist, required files, project types and restricted words. Every permission is checked in
// the service behind each handler.
const router = Router();

// Project types: anyone signed in reads; a Super Admin changes.
router.get('/project-types', requireActor(), listProjectTypesHandler);
router.post('/project-types', requireActor(), createProjectTypeHandler);
router.patch('/project-types/:id', requireActor(), updateProjectTypeHandler);
router.delete('/project-types/:id', requireActor(), switchOffProjectTypeHandler);

// Restricted words: anyone signed in reads; a Super Admin saves.
router.get('/restricted-words', requireActor(), getRestrictedWordsHandler);
router.put('/restricted-words', requireActor(), setRestrictedWordsHandler);

// The order's checklist. The task routes answer under both /checklist/tasks and /tasks.
router.get('/orders/:orderId/checklist', requireActor(), getChecklistHandler);
router.post('/orders/:orderId/checklist/confirm', requireActor(), confirmChecklistHandler);
for (const base of ['/orders/:orderId/checklist/tasks', '/orders/:orderId/tasks']) {
  router.post(base, requireActor(), addTaskHandler);
  router.delete(`${base}/:taskId`, requireActor(), removeTaskHandler);
  router.post(`${base}/:taskId/done`, requireActor(), setTaskDoneHandler);
}

// The order's required files.
router.get('/orders/:orderId/files', requireActor(), getOrderFilesHandler);
router.put('/orders/:orderId/files', requireActor(), putOrderFileHandler);
router.delete('/orders/:orderId/files/:id', requireActor(), deleteOrderFileHandler);

export const FlowWorkRoutes = router;
