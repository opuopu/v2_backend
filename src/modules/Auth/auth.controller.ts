import { Request } from 'express';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';
import * as AuthService from './auth.service';
import { clearRefreshCookieOptions, REFRESH_COOKIE, refreshCookieOptions } from './auth.utils';
import {
  changePasswordBodySchema,
  emailChangeConfirmBodySchema,
  emailChangeRequestBodySchema,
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
    data: { accessToken: result.accessToken, user: result.user },
  });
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
  login,
  refresh,
  logout,
  requestPasswordReset,
  confirmPasswordReset,
  changePassword,
  requestEmailChange,
  confirmEmailChange,
};
