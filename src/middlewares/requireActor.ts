import { NextFunction, Request, RequestHandler, Response } from 'express';
import jwt from 'jsonwebtoken';
import config from '../config';
import AppError from '../errors/AppError';
import { prisma } from '../lib/prisma';
import { getOrgTree } from '../authz/orgTree';
import type { Actor, OrgTree } from '../authz/types';

/** What every access token carries. Login (T-007) issues tokens in this shape. */
export type AccessTokenPayload = { userId: string; sessionVersion: number };

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const NO_SESSION = 'You are not logged in';

const readToken = (req: Request): string | null => {
  const header = req.headers.authorization;
  if (!header) return null;
  const token = header.startsWith('Bearer ') ? header.slice(7) : header;
  return token.trim() || null;
};

const verifyToken = (token: string): AccessTokenPayload | null => {
  try {
    const decoded = jwt.verify(token, config.jwt_access_secret);
    if (typeof decoded !== 'object' || decoded === null) return null;
    const { userId, sessionVersion } = decoded as Record<string, unknown>;
    if (typeof userId !== 'string' || typeof sessionVersion !== 'number') return null;
    return { userId, sessionVersion };
  } catch {
    return null;
  }
};

/**
 * Step 2 of the request flow: who is calling. Verifies the access token, loads the user,
 * memberships, tool grants and the org tree, and refuses blocked, invited-only, deleted and
 * stale sessions with 401. A Viewer is refused on every write with 403.
 */
export const REQUIRE_ACTOR_MARK = Symbol.for('requireActor');

export const requireActor = (): RequestHandler => {
  const handler: RequestHandler = async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const token = readToken(req);
      const payload = token ? verifyToken(token) : null;
      if (!payload) throw new AppError(401, NO_SESSION);

      const user = await prisma.user.findUnique({
        where: { id: payload.userId },
        select: {
          id: true,
          systemRole: true,
          accountStatus: true,
          deletedAt: true,
          sessionVersion: true,
          memberships: { select: { unitId: true, position: true } },
          toolPermissions: { select: { permission: true } },
          complaintManager: { select: { id: true } },
        },
      });

      if (
        !user ||
        user.deletedAt !== null ||
        user.accountStatus !== 'ACTIVE' ||
        user.sessionVersion !== payload.sessionVersion
      ) {
        throw new AppError(401, NO_SESSION);
      }

      const actor: Actor = {
        id: user.id,
        systemRole: user.systemRole,
        accountStatus: user.accountStatus,
        deleted: false,
        memberships: user.memberships,
        toolPermissions: user.toolPermissions.map((t) => t.permission),
        isComplaintManager: user.complaintManager !== null,
      };

      if (actor.systemRole === 'VIEWER' && !READ_METHODS.has(req.method)) {
        throw new AppError(403, 'You are not allowed to do this');
      }

      req.actor = actor;
      req.orgTree = await getOrgTree();
      next();
    } catch (err) {
      next(err);
    }
  };
  // Lets the route guard test see that a route is behind this check.
  (handler as unknown as Record<symbol, boolean>)[REQUIRE_ACTOR_MARK] = true;
  return handler;
};

/** Step 3 of the request flow: a rule check. Must run after requireActor(); a refusal is 403. */
export const authorize =
  (rule: (actor: Actor, tree: OrgTree, req: Request) => boolean | Promise<boolean>): RequestHandler =>
  async (req: Request, _res: Response, next: NextFunction) => {
    try {
      if (!req.actor || !req.orgTree) throw new AppError(401, NO_SESSION);
      if (!(await rule(req.actor, req.orgTree, req))) {
        throw new AppError(403, 'You are not allowed to do this');
      }
      next();
    } catch (err) {
      next(err);
    }
  };
