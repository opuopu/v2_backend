import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { TicketController } from './ticket.controller';

const router = Router();

// T-290 / ADR 0060 §6.1
// T-291 / ADR 0060 §6.2: ticket hours (the sla.* keys)
router.get('/hours', requireActor(), TicketController.hours);
router.patch('/hours', requireActor(), TicketController.updateHours);
router.get('/mine', requireActor(), TicketController.mine);
router.get('/projects/:projectId', requireActor(), TicketController.forProject);
router.post('/:id/resolve', requireActor(), TicketController.resolve);
// T-333 / ADR 0070 §4
router.post('/:id/reopen', requireActor(), TicketController.reopen);

export const TicketRoutes = router;
