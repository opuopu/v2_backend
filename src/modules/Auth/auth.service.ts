import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import config from '../../config';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { PgRateLimitStore } from '../../lib/pgRateLimitStore';
import { createRateLimiter, FallbackRateLimitStore, MemoryRateLimitStore } from '../../lib/rateLimiter';
import { safeUserSelect, SafeUser, toSafeUser } from '../../lib/safeUser';
import { mustChangePasswordError, type AccessTokenPayload } from '../../middlewares/requireActor';
import { writeAudit } from '../../lib/audit';
import { getMailer } from '../../lib/mailer';
import { mustChangePasswordNow } from '../../lib/testAccounts';
import { generateToken, hashToken } from '../Invite/invite.utils';
import type {
  ChangePasswordInput,
  EmailChangeRequestInput,
  FirstPasswordInput,
  LoginInput,
  ResetConfirmInput,
} from './auth.validation';
import {
  EMAIL_CHANGE_TTL_MS,
  emailChangeEmail,
  RESET_TTL_MS,
  resetEmail,
  signAccessToken,
  signRefreshToken,
  verifyAccessToken,
  verifyRefreshToken,
} from './auth.utils';
import { endOpenSession } from '../Shift/shiftSession.service';

/** The one message for every login failure, so nobody can tell whether an account exists. */
export const INVALID_LOGIN = 'Invalid employee ID or password';
const NO_SESSION = 'You are not logged in';
const TOO_MANY = 'Too many login attempts. Try again later.';

// ADR 0015: failures count per employee ID + IP (so one person's typos do not lock out colleagues
// behind the same office IP) and, more loosely, per employee ID across all IPs (distributed guessing).
// Counters live in Postgres so every API process shares them; on a database fault each process
// falls back to its own in-memory counters.
export const LOGIN_LIMIT = { max: 5, windowMs: 15 * 60 * 1000 };
export const LOGIN_ID_LIMIT = { max: 20, windowMs: 15 * 60 * 1000 };
export const loginRateLimitStore = new FallbackRateLimitStore(new PgRateLimitStore(prisma), new MemoryRateLimitStore());
const loginLimiter = createRateLimiter(loginRateLimitStore, LOGIN_LIMIT);
const loginIdLimiter = createRateLimiter(loginRateLimitStore, LOGIN_ID_LIMIT);

const normId = (employeeId: string) => employeeId.toLowerCase();
const pairKey = (employeeId: string, ip: string) => `login:pair:${normId(employeeId)}:${ip}`;
const idKey = (employeeId: string) => `login:id:${normId(employeeId)}`;
// Only a malformed body, which has no employee ID, counts against the bare IP.
const ipKey = (ip: string) => `login:ip:${ip}`;

const credentialSelect = {
  ...safeUserSelect,
  passwordHash: true,
  email: true,
  emailVerifiedAt: true,
  accountStatus: true,
  deletedAt: true,
  sessionVersion: true,
  mustChangePassword: true,
  tempPasswordExpiresAt: true,
  isTest: true,
} as const;

// Compared against when there is no stored hash, so a missing account costs the same time.
let dummyHash: Promise<string> | null = null;
const getDummyHash = () =>
  (dummyHash ??= bcrypt.hash(crypto.randomBytes(16).toString('hex'), config.bcrypt_salt_rounds));

/** An email must be verified before the account can be used. ADR 0099: an account without an email has nothing to verify. */
const emailSettled = (u: { email: string | null; emailVerifiedAt: Date | null }): boolean => u.email === null || u.emailVerifiedAt !== null;

/** ADR 0036: the login field holds an email (it has an @) or an employee ID. */
const loginWhere = (login: string) => (login.includes('@') ? { email: login.toLowerCase() } : { employeeId: login });

/**
 * The single credential check: bcrypt password, verified email, ACTIVE status, not deleted.
 * Returns null on any failure without saying which. `login` is an employee ID or an email.
 */
export const verifyCredentials = async (login: string, password: string) => {
  const user = await prisma.user.findUnique({ where: loginWhere(login), select: credentialSelect });
  const passwordOk = await bcrypt.compare(password, user?.passwordHash ?? (await getDummyHash()));
  if (
    !user ||
    !user.passwordHash ||
    !passwordOk ||
    !emailSettled(user) ||
    user.accountStatus !== 'ACTIVE' ||
    user.deletedAt !== null
  ) {
    return null;
  }
  return user;
};

export const TEMP_PASSWORD_EXPIRED = 'Your temporary password has expired. Ask your Team Lead for a new one.';

export type LoginResult = { accessToken: string; refreshToken: string; user: SafeUser; mustChangePassword: boolean };

export const login = async (input: LoginInput | null, ip: string): Promise<LoginResult> => {
  // Known and unknown employee IDs take exactly the same path, so the limits reveal nothing.
  const limits = input
    ? await Promise.all([
        loginLimiter.consume(pairKey(input.employeeId, ip)),
        loginIdLimiter.consume(idKey(input.employeeId)),
      ])
    : [await loginLimiter.consume(ipKey(ip))];
  if (limits.some((l) => !l.allowed)) throw new AppError(429, TOO_MANY);

  const user = input ? await verifyCredentials(input.employeeId, input.password) : null;
  if (!user || !input) throw new AppError(401, INVALID_LOGIN);
  // ADR 0049: a test account (isTest) skips the temporary-password step, outside production.
  const mustChange = mustChangePasswordNow(user);
  // Only someone who knows the temporary password learns that it has expired.
  if (
    mustChange &&
    (!user.tempPasswordExpiresAt || user.tempPasswordExpiresAt.getTime() <= Date.now())
  ) {
    throw new AppError(401, TEMP_PASSWORD_EXPIRED);
  }

  // Success clears this employee + IP and takes back its own count on the ID, but does not wipe
  // the ID's earlier failures from other IPs.
  await Promise.all([
    loginLimiter.reset(pairKey(input.employeeId, ip)),
    loginIdLimiter.refund(idKey(input.employeeId)),
  ]);

  await prisma.user.updateMany({ where: { id: user.id }, data: { lastLoginAt: new Date() } });

  const payload: AccessTokenPayload = { userId: user.id, sessionVersion: user.sessionVersion };
  return {
    accessToken: signAccessToken(payload),
    refreshToken: signRefreshToken(payload),
    user: toSafeUser(user),
    mustChangePassword: mustChange,
  };
};

/** Issues a new access token after checking status, deletion and session version again. */
export const refresh = async (refreshToken: string | undefined): Promise<{ accessToken: string }> => {
  const payload = refreshToken ? verifyRefreshToken(refreshToken) : null;
  if (!payload) throw new AppError(401, NO_SESSION);

  const user = await prisma.user.findUnique({
    where: { id: payload.userId },
    select: { id: true, accountStatus: true, deletedAt: true, email: true, emailVerifiedAt: true, sessionVersion: true },
  });
  if (
    !user ||
    user.deletedAt !== null ||
    user.accountStatus !== 'ACTIVE' ||
    !emailSettled(user) ||
    user.sessionVersion !== payload.sessionVersion
  ) {
    throw new AppError(401, NO_SESSION);
  }
  return { accessToken: signAccessToken({ userId: user.id, sessionVersion: user.sessionVersion }) };
};

/**
 * Ends the session by raising sessionVersion, which also ends the user's other open sessions.
 * Works from the refresh cookie or the access token; an unknown or stale token is a no-op.
 */
export const logout = async (refreshToken: string | undefined, accessToken: string | null): Promise<void> => {
  const payload =
    (refreshToken ? verifyRefreshToken(refreshToken) : null) ??
    (accessToken ? verifyAccessToken(accessToken) : null);
  if (!payload) return;
  const done = await prisma.user.updateMany({
    where: { id: payload.userId, sessionVersion: payload.sessionVersion },
    data: { sessionVersion: { increment: 1 } },
  });
  if (done.count === 0) return;
  // T-276 / ADR 0060 §5.2: logging out ends the open shift and releases its profiles. Logout itself never fails on it.
  try {
    await endOpenSession(payload.userId, 'LOGOUT');
  } catch (err) {
    console.error('Logout: shift not ended', (err as Error).message);
  }
};

// ─────────────── Password reset, password change, email change (T-009) ───────────────

/** The one reply to every well-formed reset request, whether or not the account exists. */
export const RESET_SENT = 'If an account uses this email, a reset link has been sent.';
export const INVALID_RESET = 'This reset link is invalid or has expired';
export const INVALID_EMAIL_LINK = 'This confirmation link is invalid or has expired';
const WRONG_PASSWORD = 'Current password is incorrect';
const TOO_MANY_TRIES = 'Too many attempts. Try again later.';

export const RESET_LIMIT = { max: 5, windowMs: 15 * 60 * 1000 };
export const TOKEN_USE_LIMIT = { max: 10, windowMs: 15 * 60 * 1000 };
export const PASSWORD_CHECK_LIMIT = { max: 5, windowMs: 15 * 60 * 1000 };
// ADR 0054: shared between API processes like the login counters, or each process would allow its own five.
export const accountRateLimitStore = new FallbackRateLimitStore(new PgRateLimitStore(prisma), new MemoryRateLimitStore());
const resetLimiter = createRateLimiter(accountRateLimitStore, RESET_LIMIT);
const tokenUseLimiter = createRateLimiter(accountRateLimitStore, TOKEN_USE_LIMIT);
const passwordCheckLimiter = createRateLimiter(accountRateLimitStore, PASSWORD_CHECK_LIMIT);

/** Loads the caller from the access token. Viewers may change their own password and email. */
const sessionUser = async (accessToken: string | null, allowMustChange = false) => {
  const payload = accessToken ? verifyAccessToken(accessToken) : null;
  if (!payload) throw new AppError(401, NO_SESSION);
  const user = await prisma.user.findUnique({
    where: { id: payload.userId },
    select: { ...credentialSelect, email: true },
  });
  if (
    !user ||
    user.deletedAt !== null ||
    user.accountStatus !== 'ACTIVE' ||
    user.sessionVersion !== payload.sessionVersion
  ) {
    throw new AppError(401, NO_SESSION);
  }
  // ADR 0036: until the temporary password is replaced, only POST /auth/password/first works.
  if (mustChangePasswordNow(user) && !allowMustChange) throw mustChangePasswordError();
  return user;
};

/** Checks the caller's current password, limited per user so a stolen session cannot guess it. */
const checkCurrentPassword = async (userId: string, passwordHash: string | null, password: string) => {
  const key = `password-check:user:${userId}`;
  const limit = await passwordCheckLimiter.consume(key);
  if (!limit.allowed) throw new AppError(429, TOO_MANY_TRIES);
  const ok = await bcrypt.compare(password, passwordHash ?? (await getDummyHash()));
  if (!ok || !passwordHash) throw new AppError(400, WRONG_PASSWORD);
  await passwordCheckLimiter.reset(key);
};

/**
 * Counts against the IP and, when the body was well formed, the account. Sends a reset link only
 * to an ACTIVE, verified, not deleted account; the caller always gets the same reply.
 */
export const requestPasswordReset = async (email: string | null, ip: string): Promise<void> => {
  const keys = [`reset:ip:${ip}`];
  if (email) keys.push(`reset:account:${email}`);
  const limits = await Promise.all(keys.map((key) => resetLimiter.consume(key)));
  if (limits.some((l) => !l.allowed)) throw new AppError(429, TOO_MANY_TRIES);
  if (!email) throw new AppError(400, 'Enter a valid email');

  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, fullName: true, accountStatus: true, deletedAt: true, emailVerifiedAt: true },
  });
  if (!user || user.accountStatus !== 'ACTIVE' || user.deletedAt !== null || !user.emailVerifiedAt) return;

  const token = generateToken();
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    // Only the newest reset link works.
    await tx.authToken.updateMany({
      where: { userId: user.id, kind: 'PASSWORD_RESET', usedAt: null },
      data: { usedAt: now },
    });
    await tx.authToken.create({
      data: {
        kind: 'PASSWORD_RESET',
        tokenHash: hashToken(token),
        userId: user.id,
        expiresAt: new Date(now.getTime() + RESET_TTL_MS),
      },
      select: { id: true },
    });
  });

  // Not awaited, so a slow or failed send cannot show whether the account exists.
  getMailer()
    .send(resetEmail(email, user.fullName, token))
    .catch(() => {
      // eslint-disable-next-line no-console
      console.warn('[mail] a password reset email could not be sent');
    });
};

/** Counts every attempt to use a reset or email-change link per IP, before the body is read. */
export const limitTokenUse = async (ip: string): Promise<void> => {
  const limit = await tokenUseLimiter.consume(`token-use:ip:${ip}`);
  if (!limit.allowed) throw new AppError(429, TOO_MANY_TRIES);
};

/** Sets the new password from a single-use link and ends every open session. */
export const confirmPasswordReset = async (input: ResetConfirmInput): Promise<void> => {
  const now = new Date();
  const record = await prisma.authToken.findUnique({
    where: { tokenHash: hashToken(input.token) },
    select: { id: true, kind: true, userId: true, expiresAt: true, usedAt: true },
  });
  if (
    !record ||
    record.kind !== 'PASSWORD_RESET' ||
    record.usedAt !== null ||
    record.expiresAt.getTime() <= now.getTime()
  ) {
    throw new AppError(400, INVALID_RESET);
  }

  const passwordHash = await bcrypt.hash(input.password, config.bcrypt_salt_rounds);

  await prisma.$transaction(async (tx) => {
    // Claim atomically: of two concurrent uses, only one can set usedAt.
    const claimed = await tx.authToken.updateMany({
      where: { id: record.id, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    if (claimed.count !== 1) throw new AppError(400, INVALID_RESET);

    const user = await tx.user.findUnique({
      where: { id: record.userId },
      select: { id: true, accountStatus: true, deletedAt: true },
    });
    if (!user || user.accountStatus !== 'ACTIVE' || user.deletedAt !== null) {
      throw new AppError(400, INVALID_RESET);
    }

    await tx.user.update({
      where: { id: user.id },
      data: { passwordHash, sessionVersion: { increment: 1 } },
      select: { id: true },
    });
    await tx.authToken.updateMany({
      where: { userId: user.id, kind: 'PASSWORD_RESET', usedAt: null },
      data: { usedAt: now },
    });
    await writeAudit(tx, {
      entity: 'USER',
      entityId: user.id,
      action: 'UPDATE',
      actorId: user.id,
      meta: { field: 'password', via: 'PASSWORD_RESET' },
    });
  });
};

/**
 * Changes the caller's password after checking the current one. Raises sessionVersion, which ends
 * every other session, and returns fresh tokens so the caller's own session continues.
 */
export const changePassword = async (
  accessToken: string | null,
  input: ChangePasswordInput,
): Promise<{ accessToken: string; refreshToken: string }> => {
  const user = await sessionUser(accessToken);
  await checkCurrentPassword(user.id, user.passwordHash, input.currentPassword);

  const passwordHash = await bcrypt.hash(input.newPassword, config.bcrypt_salt_rounds);
  const sessionVersion = await prisma.$transaction(async (tx) => {
    const updated = await tx.user.updateMany({
      where: { id: user.id, sessionVersion: user.sessionVersion },
      data: { passwordHash, sessionVersion: { increment: 1 } },
    });
    // The session ended while the request ran.
    if (updated.count !== 1) throw new AppError(401, NO_SESSION);
    await tx.authToken.updateMany({
      where: { userId: user.id, kind: 'PASSWORD_RESET', usedAt: null },
      data: { usedAt: new Date() },
    });
    await writeAudit(tx, {
      entity: 'USER',
      entityId: user.id,
      action: 'UPDATE',
      actorId: user.id,
      meta: { field: 'password', via: 'PASSWORD_CHANGE' },
    });
    return user.sessionVersion + 1;
  });

  const payload: AccessTokenPayload = { userId: user.id, sessionVersion };
  return { accessToken: signAccessToken(payload), refreshToken: signRefreshToken(payload) };
};

/**
 * ADR 0036: the first password after a temporary one. Only for someone who must change it. Uses the
 * same strength rules, clears the flag, raises sessionVersion and returns fresh tokens.
 */
export const setFirstPassword = async (
  accessToken: string | null,
  input: FirstPasswordInput,
): Promise<{ accessToken: string; refreshToken: string }> => {
  const user = await sessionUser(accessToken, true);
  if (!user.mustChangePassword) throw new AppError(409, 'Your password is already set');
  if (user.passwordHash && (await bcrypt.compare(input.newPassword, user.passwordHash))) {
    throw new AppError(400, 'Choose a password different from the temporary one');
  }

  const passwordHash = await bcrypt.hash(input.newPassword, config.bcrypt_salt_rounds);
  const sessionVersion = await prisma.$transaction(async (tx) => {
    const updated = await tx.user.updateMany({
      where: { id: user.id, sessionVersion: user.sessionVersion, mustChangePassword: true },
      data: {
        passwordHash,
        mustChangePassword: false,
        tempPasswordExpiresAt: null,
        sessionVersion: { increment: 1 },
      },
    });
    if (updated.count !== 1) throw new AppError(401, NO_SESSION);
    await writeAudit(tx, {
      entity: 'USER',
      entityId: user.id,
      action: 'UPDATE',
      actorId: user.id,
      meta: { field: 'password', via: 'FIRST_PASSWORD' },
    });
    return user.sessionVersion + 1;
  });

  const payload: AccessTokenPayload = { userId: user.id, sessionVersion };
  return { accessToken: signAccessToken(payload), refreshToken: signRefreshToken(payload) };
};

/**
 * Sends a 24-hour confirmation link to the new address. The stored email does not change until
 * the link is opened. If the email cannot be sent, nothing is saved.
 */
export const requestEmailChange = async (
  accessToken: string | null,
  input: EmailChangeRequestInput,
): Promise<{ expiresAt: Date }> => {
  const user = await sessionUser(accessToken);
  await checkCurrentPassword(user.id, user.passwordHash, input.currentPassword);

  if (input.newEmail === user.email) throw new AppError(400, 'This is already your email');
  const taken = await prisma.user.findUnique({ where: { email: input.newEmail }, select: { id: true } });
  if (taken) throw new AppError(409, 'This email is already in use');

  const token = generateToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + EMAIL_CHANGE_TTL_MS);

  await prisma.$transaction(
    async (tx) => {
      // Only the newest email-change link works.
      await tx.authToken.updateMany({
        where: { userId: user.id, kind: 'EMAIL_CHANGE', usedAt: null },
        data: { usedAt: now },
      });
      await tx.authToken.create({
        data: {
          kind: 'EMAIL_CHANGE',
          tokenHash: hashToken(token),
          userId: user.id,
          newEmail: input.newEmail,
          createdById: user.id,
          expiresAt,
        },
        select: { id: true },
      });
      try {
        await getMailer().send(emailChangeEmail(input.newEmail, user.fullName, token));
      } catch {
        throw new AppError(502, 'The confirmation email could not be sent. Try again.');
      }
    },
    { timeout: 20_000 },
  );

  return { expiresAt };
};

/** Opens an email-change link: the account's email becomes the new, now verified, address. */
export const confirmEmailChange = async (token: string): Promise<void> => {
  const now = new Date();
  const record = await prisma.authToken.findUnique({
    where: { tokenHash: hashToken(token) },
    select: { id: true, kind: true, userId: true, newEmail: true, expiresAt: true, usedAt: true },
  });
  if (
    !record ||
    record.kind !== 'EMAIL_CHANGE' ||
    record.usedAt !== null ||
    record.expiresAt.getTime() <= now.getTime() ||
    !record.newEmail
  ) {
    throw new AppError(400, INVALID_EMAIL_LINK);
  }
  const newEmail = record.newEmail;

  await prisma.$transaction(async (tx) => {
    const claimed = await tx.authToken.updateMany({
      where: { id: record.id, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    if (claimed.count !== 1) throw new AppError(400, INVALID_EMAIL_LINK);

    const user = await tx.user.findUnique({
      where: { id: record.userId },
      select: { id: true, accountStatus: true, deletedAt: true },
    });
    if (!user || user.accountStatus !== 'ACTIVE' || user.deletedAt !== null) {
      throw new AppError(400, INVALID_EMAIL_LINK);
    }
    // The address may have been taken since the link was sent.
    const taken = await tx.user.findUnique({ where: { email: newEmail }, select: { id: true } });
    if (taken && taken.id !== user.id) throw new AppError(409, 'This email is already in use');

    await tx.user.update({
      where: { id: user.id },
      data: { email: newEmail, emailVerifiedAt: now },
      select: { id: true },
    });
    // Reset links sent to the old address stop working.
    await tx.authToken.updateMany({
      where: { userId: user.id, kind: 'PASSWORD_RESET', usedAt: null },
      data: { usedAt: now },
    });
    await writeAudit(tx, {
      entity: 'USER',
      entityId: user.id,
      action: 'UPDATE',
      actorId: user.id,
      meta: { field: 'email', via: 'EMAIL_CHANGE' },
    });
  });
};

/**
 * The logged-in person, in the safe shape, plus whether a temporary password must be replaced first
 * (ADR 0036). The frontend asks for it after a page reload.
 */
export const getCurrentUser = async (userId: string): Promise<SafeUser & { mustChangePassword: boolean }> => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { ...safeUserSelect, mustChangePassword: true, isTest: true },
  });
  if (!user) throw new AppError(401, NO_SESSION);
  return { ...toSafeUser(user), mustChangePassword: mustChangePasswordNow(user) };
};
