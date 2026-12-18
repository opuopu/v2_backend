import { Router } from 'express';
import { FlowOrderRoutes } from './flow.orders.route';
import { FlowWorkRoutes } from './flow.work.route';

// ADR 0102: version 2. Orders and dashboards (T-383), and checklist, files, project types and restricted words (T-382).
const router = Router();
router.use(FlowWorkRoutes);
router.use(FlowOrderRoutes);

export const FlowRoutes = router;
