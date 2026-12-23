import { Request } from 'express';
import { features } from '../../config/features';
import AppError from '../../errors/AppError';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import { menuFor } from '../../authz/menu';
import {
  canAddPeople,
  canAddPeopleSomewhere,
  canMapTeamAlias,
  canReadAuditLog,
  canRegisterSheetTab,
  canSeeSalesTeam,
  canOpenProfilesPage,
  canSeeNoTeamProjects,
  canSyncNow,
  canSyncStatus,
  canEditShifts,
  flowRoleOf,
} from '../../authz/rules';
import { canHoldProfiles } from '../Shift/shiftSession.service';
import { canSeeProfilesBoard, leadsAnySalesTeam } from '../Shift/shiftHold.service';
import { canSeeDashboard } from '../Work/work.dashboard';
import { canUseOpsDesk, isOpsMember, isSalesUser } from '../Work/work.desk';
import * as AuthService from './auth.service';
import { clearRefreshCookieOptions, REFRESH_COOKIE, refreshCookieOptions } from './auth.utils';
import {
  changePasswordBodySchema,
  emailChangeConfirmBodySchema,
  emailChangeRequestBodySchema,
  firstPasswordBodySchema,
  loginBodySchema,
  resetConfirmBodySchema,
  resetRequestBodySchema,
} from './auth.validation';

const bearer = (req: Request): string | null => {
  const header = req.headers.authorization;
  if (!header) return null;
  const token = header.startsWith('Bearer ') ? header.slice(7) : header;
  return token.trim() || null;
};

const refreshCookie = (req: Request): string | undefined => {
  const value = req.cookies?.[REFRESH_COOKIE];
  return typeof value === 'string' && value ? value : undefined;
};

const login = catchAsync(async (req, res) => {
  const parsed = loginBodySchema.safeParse(req.body);
  const result = await AuthService.login(parsed.success ? parsed.data : null, req.ip ?? 'unknown');
  res.cookie(REFRESH_COOKIE, result.refreshToken, refreshCookieOptions(result.refreshToken));
  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'Logged in',
    data: { accessToken: result.accessToken, user: result.user, mustChangePassword: result.mustChangePassword },
  });
});

const me = catchAsync(async (req, res) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  const data = await AuthService.getCurrentUser(req.actor.id);
  sendResponse(res, { statusCode: 200, success: true, message: 'Current user', data });
});

const access = catchAsync(async (req, res) => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  const tree = req.orgTree;
  const data = {
    systemRole: req.actor.systemRole,
    menu: menuFor(req.actor, tree),
    // ADR 0102: which set of screens to show. The routes check their own rules.
    flowRole: tree ? flowRoleOf(req.actor, tree) : 'NONE',
    toolPermissions: req.actor.toolPermissions,
    // Flags the frontend needs to hide buttons. The routes check the same rules again.
    capabilities: {
      isComplaintManager: req.actor.isComplaintManager,
      canReadAuditLog: canReadAuditLog(req.actor),
      canAddPeople: canAddPeople(req.actor),
      ...(tree
        ? {
            // ADR 0112: the People page for a Leader or Manager who may add people to their own teams.
            canManagePeople: canAddPeopleSomewhere(req.actor, tree),
            canRegisterSheet: canRegisterSheetTab(req.actor, tree),
            canSyncNow: canSyncNow(req.actor, tree),
            // ADR 0058: "Sync status now".
            canSyncStatus: canSyncStatus(req.actor, tree),
            canMapTeamNames: [...tree.values()].some((n) => n.type === 'TEAM' && canMapTeamAlias(req.actor!, tree, n.id)),
            canOpenStations: [...tree.values()].some((n) => canSeeSalesTeam(req.actor!, tree, n.id)),
            // ADR 0048: the Profiles page (with Unassigned) and the "No team" project filter.
            canManageProfiles: canOpenProfilesPage(req.actor, tree),
            canSeeNoTeamProjects: canSeeNoTeamProjects(req.actor, tree),
            // T-283 / ADR 0060: shift screens. The shift routes check the same rules again.
            canHoldProfiles: canHoldProfiles(req.actor, tree),
            canEditShifts: canEditShifts(req.actor, tree),
            canSeeLiveProfiles: leadsAnySalesTeam(req.actor, tree),
            // ADR 0067: the Profiles board, the same check as GET /shifts/live.
            canSeeProfilesBoard: canSeeProfilesBoard(req.actor, tree),
            // The shell menu: the same checks as GET /work/ops-desk and GET /work/my-tasks.
            canUseOpsDesk: await canUseOpsDesk(req.actor, tree),
            isOpsMember: isOpsMember(req.actor, tree),
            // T-324: the same check as GET /work/sales-desk (the Sales "My dashboard").
            canSeeSalesDesk: isSalesUser(req.actor, tree),
            // T-322: the same check as GET /work/dashboard, so the menu and the landing page need not call it.
            canSeeDashboard: canSeeDashboard(req.actor, tree),
            isTeamLead: req.actor.memberships.some((m) => m.position === 'HEAD' && tree.get(m.unitId)?.type === 'TEAM'),
          }
        : {}),
    },
    // T-337: the feature switches (src/config/features.ts), the one source the frontend hides features by.
    features: { clientUpdates: features.clientUpdates, ai: features.ai, dailyLog: features.dailyLog },
  };
  sendResponse(res, { statusCode: 200, success: true, message: 'Access', data });
});

const refresh = catchAsync(async (req, res) => {
  const data = await AuthService.refresh(refreshCookie(req));
  sendResponse(res, { statusCode: 200, success: true, message: 'Session refreshed', data });
});

const logout = catchAsync(async (req, res) => {
  await AuthService.logout(refreshCookie(req), bearer(req));
  res.clearCookie(REFRESH_COOKIE, clearRefreshCookieOptions);
  sendResponse(res, { statusCode: 200, success: true, message: 'Logged out', data: null });
});

const requestPasswordReset = catchAsync(async (req, res) => {
  const parsed = resetRequestBodySchema.safeParse(req.body);
  await AuthService.requestPasswordReset(parsed.success ? parsed.data.email : null, req.ip ?? 'unknown');
  sendResponse(res, { statusCode: 200, success: true, message: AuthService.RESET_SENT, data: null });
});

const confirmPasswordReset = catchAsync(async (req, res) => {
  await AuthService.limitTokenUse(req.ip ?? 'unknown');
  const input = resetConfirmBodySchema.parse(req.body);
  await AuthService.confirmPasswordReset(input);
  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'Password changed. You can now log in.',
    data: null,
  });
});

const changePassword = catchAsync(async (req, res) => {
  const input = changePasswordBodySchema.parse(req.body);
  const result = await AuthService.changePassword(bearer(req), input);
  res.cookie(REFRESH_COOKIE, result.refreshToken, refreshCookieOptions(result.refreshToken));
  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'Password changed. Other sessions have been logged out.',
    data: { accessToken: result.accessToken },
  });
});

const firstPassword = catchAsync(async (req, res) => {
  const input = firstPasswordBodySchema.parse(req.body);
  const result = await AuthService.setFirstPassword(bearer(req), input);
  res.cookie(REFRESH_COOKIE, result.refreshToken, refreshCookieOptions(result.refreshToken));
  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'Password set',
    data: { accessToken: result.accessToken },
  });
});

const requestEmailChange = catchAsync(async (req, res) => {
  const input = emailChangeRequestBodySchema.parse(req.body);
  const data = await AuthService.requestEmailChange(bearer(req), input);
  sendResponse(res, {
    statusCode: 200,
    success: true,
    message: 'A confirmation link has been sent to the new email',
    data,
  });
});

const confirmEmailChange = catchAsync(async (req, res) => {
  await AuthService.limitTokenUse(req.ip ?? 'unknown');
  const input = emailChangeConfirmBodySchema.parse(req.body);
  await AuthService.confirmEmailChange(input.token);
  sendResponse(res, { statusCode: 200, success: true, message: 'Email changed', data: null });
});

export const AuthController = {
  me,
  access,
  login,
  refresh,
  logout,
  requestPasswordReset,
  confirmPasswordReset,
  changePassword,
  firstPassword,
  requestEmailChange,
  confirmEmailChange,
};
