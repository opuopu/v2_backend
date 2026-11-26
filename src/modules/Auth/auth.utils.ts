import { CookieOptions } from 'express';
import jwt, { SignOptions } from 'jsonwebtoken';
import config from '../../config';
import type { MailMessage } from '../../lib/mailer';
import type { AccessTokenPayload } from '../../middlewares/requireActor';

export const REFRESH_COOKIE = 'refreshToken';
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

type RefreshTokenPayload = AccessTokenPayload & { typ: 'refresh' };

const expiresIn = (value: string) => value as SignOptions['expiresIn'];

export const signAccessToken = (payload: AccessTokenPayload): string =>
  jwt.sign({ userId: payload.userId, sessionVersion: payload.sessionVersion }, config.jwt_access_secret, {
    expiresIn: expiresIn(config.jwt_access_expires_in),
  });

export const signRefreshToken = (payload: AccessTokenPayload): string =>
  jwt.sign(
    { userId: payload.userId, sessionVersion: payload.sessionVersion, typ: 'refresh' },
    config.jwt_refresh_secret,
    { expiresIn: expiresIn(config.jwt_refresh_expires_in) },
  );

const readPayload = (decoded: unknown): Record<string, unknown> | null =>
  typeof decoded === 'object' && decoded !== null ? (decoded as Record<string, unknown>) : null;

export const verifyRefreshToken = (token: string): AccessTokenPayload | null => {
  try {
    const p = readPayload(jwt.verify(token, config.jwt_refresh_secret)) as Partial<RefreshTokenPayload> | null;
    if (!p || p.typ !== 'refresh') return null;
    if (typeof p.userId !== 'string' || typeof p.sessionVersion !== 'number') return null;
    return { userId: p.userId, sessionVersion: p.sessionVersion };
  } catch {
    return null;
  }
};

export const verifyAccessToken = (token: string): AccessTokenPayload | null => {
  try {
    const p = readPayload(jwt.verify(token, config.jwt_access_secret));
    if (!p || typeof p.userId !== 'string' || typeof p.sessionVersion !== 'number') return null;
    return { userId: p.userId, sessionVersion: p.sessionVersion };
  } catch {
    return null;
  }
};

const baseCookie: CookieOptions = {
  httpOnly: true,
  secure: config.NODE_ENV === 'production',
  sameSite: 'strict',
  path: REFRESH_COOKIE_PATH,
};

/** Cookie options for a refresh token; the cookie expires with the token. */
export const refreshCookieOptions = (token: string): CookieOptions => {
  const decoded = readPayload(jwt.decode(token));
  const exp = decoded && typeof decoded.exp === 'number' ? decoded.exp : undefined;
  return exp ? { ...baseCookie, expires: new Date(exp * 1000) } : baseCookie;
};

export const clearRefreshCookieOptions: CookieOptions = baseCookie;

export const RESET_TTL_MS = 15 * 60 * 1000;
export const EMAIL_CHANGE_TTL_MS = 24 * 60 * 60 * 1000;

// Tokens go in the fragment, so they are not sent to servers or kept in access logs.
export const resetEmail = (to: string, fullName: string, token: string): MailMessage => ({
  to,
  subject: 'Reset your SAA Portal password',
  text:
    `Hello ${fullName},\n\n` +
    `Someone asked to reset the password of your SAA Portal account. Set a new one with this link:\n` +
    `${config.app_url}/reset-password#token=${token}\n\n` +
    'The link works once and expires in 15 minutes. If you did not ask for this, ignore this email.',
});

export const emailChangeEmail = (to: string, fullName: string, token: string): MailMessage => ({
  to,
  subject: 'Confirm your new SAA Portal email',
  text:
    `Hello ${fullName},\n\n` +
    `Confirm this address as the email of your SAA Portal account with this link:\n` +
    `${config.app_url}/confirm-email#token=${token}\n\n` +
    'The link works once and expires in 24 hours. Your email stays the same until you open it.',
});
