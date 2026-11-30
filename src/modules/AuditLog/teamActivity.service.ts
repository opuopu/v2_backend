import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { canReadTeamActivity } from '../../authz/rules';
import type { Actor, OrgTree } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import { buildMeta, getPagination } from '../../utils/pagination';

const FORBIDDEN = 'You are not allowed to do this';

const SUMMARIES: Record<string, string> = {
  'ORG_UNIT:CREATE': 'Team created',
  'ORG_UNIT:LEAD_CHANGE': 'Team Lead changed',
  'MEMBERSHIP:CREATE': 'Member added',
  'USER:RESET_PASSWORD': 'Password reset',
  'USER:BLOCK': 'Member blocked',
  'USER:UNBLOCK': 'Member unblocked',
  'USER:PURGE': 'Member permanently deleted',
  'PROFILE:PROFILE_ADD': 'Profile added',
  'PROFILE:PROFILE_REMOVE': 'Profile removed',
  'PROFILE:PROFILE_MOVE': 'Profile moved',
};

const teamMatch = (teamId: string): Prisma.AuditLogWhereInput => ({
  OR: [
    { meta: { path: ['teamId'], equals: teamId } },
    { meta: { path: ['toTeamId'], equals: teamId } },
    { meta: { path: ['fromTeamId'], equals: teamId } },
    { entity: 'ORG_UNIT', entityId: teamId },
  ],
});

const actionMatch: Prisma.AuditLogWhereInput = {
  OR: [
    { entity: { in: ['ORG_UNIT', 'MEMBERSHIP'] }, action: { in: ['CREATE', 'LEAD_CHANGE'] } },
    { entity: 'USER', action: { in: ['RESET_PASSWORD', 'BLOCK', 'UNBLOCK', 'PURGE'] } },
    { entity: 'PROFILE', action: { in: ['PROFILE_ADD', 'PROFILE_REMOVE', 'PROFILE_MOVE'] } },
  ],
};

export type TeamActivityQuery = { teamId: string; page?: number; limit?: number };

/** Read only. Super Admin, the managers above the team and the team's own Lead (rule canReadTeamActivity). */
export const listTeamActivity = async (actor: Actor, tree: OrgTree, query: TeamActivityQuery) => {
  if (!canReadTeamActivity(actor, tree, query.teamId)) throw new AppError(403, FORBIDDEN);
  const where: Prisma.AuditLogWhereInput = { AND: [teamMatch(query.teamId), actionMatch] };
  const { page, limit, skip, take } = getPagination(query);
  const [rows, total] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      orderBy: { id: 'desc' },
      skip,
      take,
      select: {
        id: true,
        action: true,
        entity: true,
        entityId: true,
        createdAt: true,
        actor: { select: { id: true, fullName: true } },
      },
    }),
    prisma.auditLog.count({ where }),
  ]);
  const data = rows.map((r) => ({
    id: String(r.id),
    action: r.action,
    entity: r.entity,
    entityId: r.entityId,
    createdAt: r.createdAt,
    actor: r.actor ? { id: r.actor.id, fullName: r.actor.fullName } : null,
    teamId: query.teamId,
    summary: SUMMARIES[`${r.entity}:${r.action}`] ?? `${r.entity} ${r.action}`,
  }));
  return { data, meta: buildMeta(page, limit, total) };
};
