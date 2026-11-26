import { Router } from 'express';
import { AuditLogRoutes } from '../modules/AuditLog/auditLog.route';
import { AuthRoutes } from '../modules/Auth/auth.route';
import { DesignationRoutes } from '../modules/Designation/designation.route';
import { InviteRoutes } from '../modules/Invite/invite.route';
import { MembershipRoutes } from '../modules/Membership/membership.route';
import { OrgUnitRoutes } from '../modules/OrgUnit/orgUnit.route';
import { ToolPermissionRoutes } from '../modules/ToolPermission/toolPermission.route';
import { UserRoutes } from '../modules/User/user.route';

type TModuleRoutes = {
  path: string;
  route: Router;
};

const router = Router();

// Feature modules register here as they are built.
const moduleRoutes: TModuleRoutes[] = [
  { path: '/auth', route: AuthRoutes },
  { path: '/invites', route: InviteRoutes },
  { path: '/designations', route: DesignationRoutes },
  { path: '/org-units', route: OrgUnitRoutes },
  { path: '/memberships', route: MembershipRoutes },
  { path: '/users', route: UserRoutes },
  { path: '/tool-permissions', route: ToolPermissionRoutes },
  { path: '/audit-logs', route: AuditLogRoutes },
];

router.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok' });
});

moduleRoutes.forEach((route) => router.use(route.path, route.route));

export default router;
