import bcrypt from 'bcryptjs';
import config from '../../config';
import AppError from '../../errors/AppError';
import { ADD_PEOPLE_ONLY, canAddMember, canAddPeople } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { getMailer } from '../../lib/mailer';
import { prisma } from '../../lib/prisma';
import { PgRateLimitStore } from '../../lib/pgRateLimitStore';
import { createRateLimiter, FallbackRateLimitStore, MemoryRateLimitStore } from '../../lib/rateLimiter';
import { safeUserSelect, SafeUser, toSafeUser } from '../../lib/safeUser';
import type { AcceptInviteInput, CreateInviteInput } from './invite.validation';
import { generateToken, hashToken, INVITE_TTL_MS, inviteEmail } from './invite.utils';

const FORBIDDEN = 'You are not allowed to do this';
/** One message for every unusable link: unknown, used, expired, or the account is no longer invited. */
export const INVALID_INVITE = 'This invite link is invalid or has expired';

export const INVITE_LIMIT = { max: 20, windowMs: 60 * 60 * 1000 };
export const ACCEPT_LIMIT = { max: 10, windowMs: 15 * 60 * 1000 };
// ADR 0054: shared between API processes (Postgres, with in-process counters if the database fails).
export const inviteRateLimitStore = new FallbackRateLimitStore(new PgRateLimitStore(prisma), new MemoryRateLimitStore());
const inviteLimiter = createRateLimiter(inviteRateLimitStore, INVITE_LIMIT);
const acceptLimiter = createRateLimiter(inviteRateLimitStore, ACCEPT_LIMIT);

export type CreateInviteResult = { user: SafeUser; expiresAt: Date };

export const createInvite = async (
  actor: Actor,
  tree: OrgTree,
  input: CreateInviteInput,
): Promise<CreateInviteResult> => {
  if (!canAddPeople(actor)) throw new AppError(403, ADD_PEOPLE_ONLY);
  const limit = await inviteLimiter.consume(`invite:actor:${actor.id}`);
  if (!limit.allowed) throw new AppError(429, 'Too many invites. Try again later.');

  // Scope first, so a caller outside the unit learns nothing about designations or people.
  const position = 'MEMBER' as const;
  if (!canAddMember(actor, tree, { unitId: input.unitId, target: null, position, designationValid: true })) {
    throw new AppError(403, FORBIDDEN);
  }

  const designation = await prisma.designation.findFirst({
    where: { id: input.designationId, isActive: true },
    select: { id: true },
  });
  if (!designation) throw new AppError(400, 'Choose an active designation');

  const existing = await prisma.user.findFirst({
    where: { OR: [{ email: input.email }, { employeeId: input.employeeId }] },
    select: { id: true },
  });
  if (existing) throw new AppError(409, 'A user with this email or employee ID already exists');

  const token = generateToken();
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS);

  // The email is sent inside the transaction, so a failed send leaves no half-made invite behind.
  const user = await prisma.$transaction(
    async (tx) => {
      const created = await tx.user.create({
        data: {
          employeeId: input.employeeId,
          fullName: input.fullName,
          email: input.email,
          designationId: input.designationId,
          accountStatus: 'INVITED',
          passwordHash: null,
        },
        select: safeUserSelect,
      });
      await tx.authToken.create({
        data: {
          kind: 'INVITE',
          tokenHash: hashToken(token),
          userId: created.id,
          unitId: input.unitId,
          designationId: input.designationId,
          position,
          createdById: actor.id,
          expiresAt,
        },
        select: { id: true },
      });
      await writeAudit(tx, {
        entity: 'USER',
        entityId: created.id,
        action: 'CREATE',
        actorId: actor.id,
        meta: { via: 'INVITE', unitId: input.unitId, designationId: input.designationId, position },
      });
      try {
        await getMailer().send(inviteEmail(input.email, input.fullName, token));
      } catch {
        throw new AppError(502, 'The invite email could not be sent. Try again.');
      }
      return created;
    },
    { timeout: 20_000 },
  );

  return { user: toSafeUser(user), expiresAt };
};

/** Counts every accept attempt per IP, before the body is even read. */
export const limitAccept = async (ip: string): Promise<void> => {
  const limit = await acceptLimiter.consume(`invite:accept:ip:${ip}`);
  if (!limit.allowed) throw new AppError(429, 'Too many attempts. Try again later.');
};

export const acceptInvite = async (input: AcceptInviteInput): Promise<void> => {
  const tokenHash = hashToken(input.token);
  const now = new Date();
  const record = await prisma.authToken.findUnique({
    where: { tokenHash },
    select: {
      id: true,
      kind: true,
      userId: true,
      unitId: true,
      designationId: true,
      position: true,
      createdById: true,
      expiresAt: true,
      usedAt: true,
    },
  });
  if (
    !record ||
    record.kind !== 'INVITE' ||
    record.usedAt !== null ||
    record.expiresAt.getTime() <= now.getTime() ||
    !record.unitId
  ) {
    throw new AppError(400, INVALID_INVITE);
  }
  const unitId = record.unitId;

  const passwordHash = await bcrypt.hash(input.password, config.bcrypt_salt_rounds);

  await prisma.$transaction(async (tx) => {
    // Claim the token atomically: of two concurrent accepts, only one can set usedAt.
    const claimed = await tx.authToken.updateMany({
      where: { id: record.id, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    if (claimed.count !== 1) throw new AppError(400, INVALID_INVITE);

    const user = await tx.user.findUnique({
      where: { id: record.userId },
      select: { id: true, accountStatus: true, deletedAt: true },
    });
    if (!user || user.accountStatus !== 'INVITED' || user.deletedAt !== null) {
      throw new AppError(400, INVALID_INVITE);
    }

    await tx.user.update({
      where: { id: user.id },
      data: {
        passwordHash,
        emailVerifiedAt: now,
        accountStatus: 'ACTIVE',
        ...(record.designationId ? { designationId: record.designationId } : {}),
      },
      select: { id: true },
    });
    const membership = await tx.membership.create({
      data: {
        userId: user.id,
        unitId,
        position: record.position ?? 'MEMBER',
        addedById: record.createdById,
      },
      select: { id: true },
    });
    // Any other open invite links for this person stop working.
    await tx.authToken.updateMany({
      where: { userId: user.id, kind: 'INVITE', usedAt: null },
      data: { usedAt: now },
    });

    await writeAudit(tx, {
      entity: 'USER',
      entityId: user.id,
      action: 'STATUS_CHANGE',
      actorId: user.id,
      changes: { accountStatus: { from: 'INVITED', to: 'ACTIVE' } },
      meta: { via: 'INVITE_ACCEPT' },
    });
    await writeAudit(tx, {
      entity: 'MEMBERSHIP',
      entityId: membership.id,
      action: 'CREATE',
      actorId: record.createdById,
      meta: { userId: user.id, unitId, position: record.position ?? 'MEMBER', via: 'INVITE_ACCEPT' },
    });
  });
};
