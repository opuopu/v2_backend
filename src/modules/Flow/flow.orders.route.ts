import { Router } from 'express';
import { requireActor } from '../../middlewares/requireActor';
import { monthsHandler, ordersHandler } from './flow.orders';
import { orderFiltersHandler } from './flow.orderFilters';
import { overviewHandler } from './flow.overview';
import { orderPageHandler } from './flow.page';
import { salesOverviewHandler } from './flow.sales';
import { deleteThreadHandler } from '../Work/work.deleteThread';
import { sheetTeamHandler } from './flow.sheetTeam';
import { assignTeamHandler, orderLinkHandler, teamChoicesHandler } from './flow.team';

// ADR 0102 / T-383: the version 2 dashboards, the Orders page and the order page header. Each handler works out the
// caller's scope on the server (flow.scope.ts); nothing here trusts a role or a team sent by the browser.
const router = Router();

router.get('/overview', requireActor(), overviewHandler);
router.get('/sales-overview', requireActor(), salesOverviewHandler);
router.get('/orders', requireActor(), ordersHandler);
// Month filter of the Orders page: the KAM months of Settings › KAM sheet.
router.get('/months', requireActor(), monthsHandler);
router.get('/order-filters', requireActor(), orderFiltersHandler);
router.get('/projects/:projectId', requireActor(), orderPageHandler);
// ADR 0109: a wrong thread, while it has no team. Super Admin only.
router.delete('/projects/:projectId', requireActor(), deleteThreadHandler);
router.get('/team-choices', requireActor(), teamChoicesHandler);
router.post('/orders/:orderId/team', requireActor(), assignTeamHandler);
// ADR 0153: where a shared order link opens.
router.get('/orders/:orderId/link', requireActor(), orderLinkHandler);
// 2026-12-30: the order's Delivered By, read again from the KAM sheet for the "Choose team" dialog.
router.get('/orders/:orderId/sheet-team', requireActor(), sheetTeamHandler);

export const FlowOrderRoutes = router;
