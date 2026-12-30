import { randomInt } from 'crypto';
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
    // A refresh token is never an access token, even when both secrets are the same.
    if (p.typ === 'refresh') return null;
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
  subject: 'Reset your STA PORTAL password',
  text:
    `Hello ${fullName},\n\n` +
    `Someone asked to reset the password of your STA PORTAL account. Set a new one with this link:\n` +
    `${config.app_url}/reset-password#token=${token}\n\n` +
    'The link works once and expires in 15 minutes. If you did not ask for this, ignore this email.',
});

export const emailChangeEmail = (to: string, fullName: string, token: string): MailMessage => ({
  to,
  subject: 'Confirm your new STA PORTAL email',
  text:
    `Hello ${fullName},\n\n` +
    `Confirm this address as the email of your STA PORTAL account with this link:\n` +
    `${config.app_url}/confirm-email#token=${token}\n\n` +
    'The link works once and expires in 24 hours. Your email stays the same until you open it.',
});

// ─────────────── Temporary passwords (ADR 0036) ───────────────

export const TEMP_PASSWORD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const TEMP_PASSWORD_LENGTH = 14;

// Look-alike characters (0 O 1 l I) are left out, so the password can be read out or copied by hand.
const LOWER = 'abcdefghijkmnpqrstuvwxyz';
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const DIGITS = '23456789';
const SYMBOLS = '!@#$%&*?-_=+';
const ALL = LOWER + UPPER + DIGITS + SYMBOLS;

const pick = (chars: string) => chars[randomInt(chars.length)];

/** A crypto-random password with lower and upper case letters, a digit and a symbol. */
export const generateTempPassword = (length = TEMP_PASSWORD_LENGTH): string => {
  const chars = [pick(LOWER), pick(UPPER), pick(DIGITS), pick(SYMBOLS)];
  while (chars.length < length) chars.push(pick(ALL));
  // Fisher-Yates, so the required characters are not always first.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
};
