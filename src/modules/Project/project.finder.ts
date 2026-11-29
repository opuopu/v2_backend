import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import type { Actor, OrgTree } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import { createGroup } from '../Conversation/conversation.service';
import { visibleWhere } from './project.service';

// A client's group is made by the team: pick the client, the profile comes from that client's orders in the KAM
// sheet, and the team types the amount (the new order is not in the sheet yet). The group is named
// "client | profile | amount". The client and profile must already be in the sheet, so a group cannot be made
// for a client the sheet does not know. The lists cover every month and orders the sheet has since dropped.

const LIMIT = 30;
const MAX_NAME = 120;

export type FinderQuery = { client?: string; profile?: string; q?: string };

export const findProjects = async (actor: Actor, tree: OrgTree, input: FinderQuery) => {
  const seen = visibleWhere(actor, tree);
  const contains = (v: string) => ({ contains: v, mode: 'insensitive' as const });

  if (!input.client) {
    const where: Prisma.ProjectWhereInput = { AND: [seen, input.q ? { clientUserId: contains(input.q) } : {}] };
    const rows = await prisma.project.groupBy({ by: ['clientUserId'], where, _count: { _all: true }, orderBy: { clientUserId: 'asc' }, take: LIMIT });
    return { step: 'client' as const, options: rows.map((r) => ({ value: r.clientUserId, count: r._count._all })) };
  }

  const where: Prisma.ProjectWhereInput = { AND: [seen, { clientUserId: input.client }, input.q ? { profileName: contains(input.q) } : {}] };
  const rows = await prisma.project.groupBy({ by: ['profileName'], where, _count: { _all: true }, orderBy: { profileName: 'asc' }, take: LIMIT });
  return { step: 'profile' as const, options: rows.map((r) => ({ value: r.profileName, count: r._count._all })) };
};

/** "1200" or "1200.5" becomes "1200" or "1200.50": no symbol, because the currency is not recorded. */
export const formatAmount = (amount: string): string => {
  const [whole, cents] = amount.split('.');
  const w = whole.replace(/^0+(?=\d)/, '');
  return cents && Number(cents) !== 0 ? `${w}.${cents.padEnd(2, '0')}` : w;
};

export const groupNameFor = (client: string, profile: string, amount: string): string => `${client} | ${profile} | $${formatAmount(amount)}`;

/**
 * Makes the group "client | profile | amount" with the caller as its Owner (people are added in Group info).
 * The client and profile must be a pair the caller can see in the KAM data. If the caller is already in a group
 * with that exact name, that group is returned instead of a second one.
 */
export const createClientGroup = async (actor: Actor, tree: OrgTree, input: { client: string; profile: string; amount: string }) => {
  const known = await prisma.project.count({ where: { AND: [visibleWhere(actor, tree), { clientUserId: input.client, profileName: input.profile }] } });
  if (known === 0) throw new AppError(404, 'This client and profile are not in the KAM sheet. Add the order to the sheet first.');

  const name = groupNameFor(input.client, input.profile, input.amount);
  if (name.length > MAX_NAME) throw new AppError(400, `The group name is too long (${name.length} of ${MAX_NAME} characters)`);

  const existing = await prisma.conversation.findFirst({
    where: { type: 'GROUP', name, isArchived: false, members: { some: { userId: actor.id, leftAt: null } } },
    select: { id: true },
  });
  if (existing) return { conversationId: existing.id, created: false, name };

  const group = await createGroup(actor, { name, memberIds: [] });
  return { conversationId: group.id, created: true, name };
};
