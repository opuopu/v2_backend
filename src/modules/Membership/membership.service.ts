import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { invalidateOrgTree } from '../../authz/orgTree';
import {
  ADD_PEOPLE_ONLY,
  ADD_TO_OWN_TEAMS,
  ancestorsOf,
  canAddMember,
  canAddPeople,
  canAddPeopleTo,
  canChangeLead,
  canChangePosition,
  canMoveMember,
  canRemoveMember,
  holdsOpsLinePost,
  isOpsTeamHead,
  leavesTeamLeadOrphaned,
  managesAnotherLine,
  mayHaveSeveralLeaders,
  positionProblem,
  REMOVE_TEAM_LEAD_FIRST,
  withoutTeamLeadPosts,
} from '../../authz/rules';
import type { Actor, OrgTree, Person, Position } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { leadTicketsHeldBy, onHeadChanged, onMemberMoved, onMemberRemoved } from './membership.hooks';
import { publishDcClient, publishDcRemoved } from '../DirectClient/dc.events';
import { dcResyncClient } from '../DirectClient/dc.resync';
import type { AddMemberInput, MoveMemberInput } from './membership.validation';

const FORBIDDEN = 'You are not allowed to do this';
/** One unit per person: where the person is now and what to do instead. */
export const alreadyInUnit = (name: string, unit: string) => `${name} is already in ${unit}. Use "Move to another team" there, or remove them from it first.`;

const personSelect = {
  id: true,
  systemRole: true,
  accountStatus: true,
  deletedAt: true,
  fullName: true,
  memberships: { select: { unitId: true, position: true } },
} as const;

type PersonRow = {
  id: string;
  systemRole: Person['systemRole'];
  accountStatus: Person['accountStatus'];
  deletedAt: Date | null;
  memberships: { unitId: string; position: Position }[];
};

const toPerson = (u: PersonRow): Person => ({
  id: u.id,
  systemRole: u.systemRole,
  accountStatus: u.accountStatus,
  deleted: u.deletedAt !== null,
  memberships: u.memberships.map((m) => ({ unitId: m.unitId, position: m.position })),
});

const membershipSelect = { id: true, userId: true, unitId: true, position: true } as const;

export type MembershipView = { id: string; userId: string; unitId: string; position: Position };

const view = (m: MembershipView): MembershipView => ({
  id: m.id,
  userId: m.userId,
  unitId: m.unitId,
  position: m.position,
});

/** Loads a membership and its person. 404 when either is missing. */
const load = async (id: string): Promise<{ membership: MembershipView; target: Person }> => {
  const membership = await prisma.membership.findUnique({ where: { id }, select: membershipSelect });
  if (!membership) throw new AppError(404, 'Membership not found');
  const user = await prisma.user.findUnique({ where: { id: membership.userId }, select: personSelect });
  if (!user) throw new AppError(404, 'Membership not found');
  return { membership, target: toPerson(user) };
};

/** What to run after the commit of a leader change (live updates of the Direct Clients chats it touched). */
export type AfterLeaderChange = () => Promise<void>;
const nothingAfter: AfterLeaderChange = async () => undefined;

/**
 * Makes room for a new leader: the unit's current Head (or, on BDT, its Manager) becomes a plain member. ADR 0099: a
 * Sales team may have several leaders, so nobody is moved there. Runs inside the transaction. With `newLeaderId`, a
 * replaced Head hands over the team's Lead work (`onHeadChanged`): open Lead tickets, backups, client chats.
 */
export const makeRoomForLeader = async (
  tx: Prisma.TransactionClient,
  actor: Actor,
  tree: OrgTree,
  unitId: string,
  position: Position,
  exceptMembershipId: string | null = null,
  newLeaderId: string | null = null,
): Promise<AfterLeaderChange> => {
  if ((position !== 'HEAD' && position !== 'MANAGER') || mayHaveSeveralLeaders(tree, unitId)) return nothingAfter;
  const current = await tx.membership.findMany({
    where: { unitId, position, ...(exceptMembershipId ? { NOT: { id: exceptMembershipId } } : {}) },
    select: membershipSelect,
  });
  const dcClientIds = new Set<string>();
  const dcRemoved: { clientId: string; userIds: string[] }[] = [];
  let handedOver = false;
  for (const m of current) {
    const handOver = position === 'HEAD' && !!newLeaderId && newLeaderId !== m.userId;
    const heldTickets = handOver ? await leadTicketsHeldBy(tx, unitId, m.userId) : [];
    // A Manager who also led this team leaves it instead of becoming a plain member: a team post next to other posts
    // can only be HEAD (rules.ts canChangePosition), and a member post would narrow his Manager screens.
    const otherPosts = await tx.membership.count({ where: { userId: m.userId, NOT: { id: m.id } } });
    if (otherPosts > 0) {
      await tx.membership.delete({ where: { id: m.id } });
      await onMemberRemoved(tx, { userId: m.userId, unitId, actorId: actor.id });
      await writeAudit(tx, {
        entity: 'MEMBERSHIP',
        entityId: m.id,
        action: 'DELETE',
        actorId: actor.id,
        changes: { before: { unitId, position }, after: null },
        meta: { userId: m.userId, unitId, reason: 'REPLACED_BY_NEW_HEAD' },
      });
    } else {
      await tx.membership.update({ where: { id: m.id }, data: { position: 'MEMBER' } });
      await writeAudit(tx, {
        entity: 'MEMBERSHIP',
        entityId: m.id,
        action: 'UPDATE',
        actorId: actor.id,
        changes: { before: { position }, after: { position: 'MEMBER' } },
        meta: { userId: m.userId, unitId, reason: 'REPLACED_BY_NEW_HEAD' },
      });
    }
    if (handOver) {
      handedOver = true;
      const r = await onHeadChanged(tx, { teamId: unitId, oldHeadId: m.userId, newHeadId: newLeaderId!, actorId: actor.id, heldTickets });
      for (const id of r.dcClientIds) dcClientIds.add(id);
      dcRemoved.push(...r.dcRemoved);
    }
  }
  // A team that had no Head: nobody hands over, so the new Head joins the team's client chats right after the commit
  // instead of at the next 10-minute resync.
  const joinChats = position === 'HEAD' && !!newLeaderId && !handedOver && tree.get(unitId)?.type === 'TEAM';
  if (dcClientIds.size === 0 && dcRemoved.length === 0 && !joinChats) return nothingAfter;
  return async () => {
    for (const r of dcRemoved) await publishDcRemoved(prisma, r.clientId, r.userIds);
    for (const id of dcClientIds) await publishDcClient(prisma, id);
    // Saved already: a failed resync is caught up by the 10-minute job instead of failing the request.
    if (joinChats) await resyncTeamClients(unitId).catch(() => undefined);
  };
};

/** Runs the per-client resync for every open Direct Clients chat of this team (adds missing automatic people). */
export const resyncTeamClients = async (teamId: string): Promise<void> => {
  const clients = await prisma.directClient.findMany({
    where: { status: { not: 'ARCHIVED' }, OR: [{ teamId }, { teamLinks: { some: { teamId } } }] },
    select: { id: true },
  });
  for (const c of clients) await dcResyncClient(c.id);
};

export const addMember = async (actor: Actor, tree: OrgTree, input: AddMemberInput): Promise<MembershipView> => {
  // ADR 0112: the same people who may add a new person to this unit.
  if (!canAddPeopleTo(actor, tree, input.unitId)) throw new AppError(403, ADD_TO_OWN_TEAMS);
  // ADR 0036: MANAGER only on Sales or BDT, no Head or Deputy on a department.
  const problem = tree.has(input.unitId) ? positionProblem(tree, input.unitId, input.position) : null;
  if (problem) throw new AppError(400, problem);
  // Scope first, so a caller outside the unit learns nothing about people or designations.
  if (
    !canAddMember(actor, tree, {
      unitId: input.unitId,
      target: null,
      position: input.position,
      designationValid: true,
    })
  ) {
    throw new AppError(403, FORBIDDEN);
  }
  const user = await prisma.user.findFirst({
    where: { id: input.userId, accountStatus: 'ACTIVE', deletedAt: null },
    select: personSelect,
  });
  if (!user) throw new AppError(404, 'User not found');
  const designation = await prisma.designation.findFirst({
    where: { id: input.designationId, isActive: true },
    select: { id: true },
  });
  if (!designation) throw new AppError(400, 'Choose an active designation');
  // One unit per person: a person whose only membership is plain Member of a department or service line above the
  // team (where an invite places them) moves into the team instead of being refused or being in both.
  const person = toPerson(user);
  const above = new Set(ancestorsOf(tree, input.unitId).map((n) => n.id));
  const upper =
    tree.get(input.unitId)?.type === 'TEAM' && person.memberships.length === 1 && person.memberships[0].position === 'MEMBER' &&
    person.memberships[0].unitId !== input.unitId && above.has(person.memberships[0].unitId) && tree.get(person.memberships[0].unitId)?.type !== 'TEAM'
      ? person.memberships[0]
      : null;
  const allowedIfFree = canAddMember(actor, tree, { unitId: input.unitId, target: { ...person, memberships: [] }, position: input.position, designationValid: true });
  if (!upper && person.memberships.length > 0 && allowedIfFree && !managesAnotherLine(tree, person, input.unitId, input.position)) {
    // E2E finding: the one-unit rule, not a missing permission, refuses this; say where the person is and what to do.
    const here = person.memberships.find((m) => m.unitId === input.unitId);
    if (here) throw new AppError(409, `${user.fullName} is already in this unit.`);
    const unit = await prisma.orgUnit.findUnique({ where: { id: person.memberships[0].unitId }, select: { name: true } });
    throw new AppError(409, alreadyInUnit(user.fullName, unit?.name ?? 'another unit'));
  }
  if (
    !canAddMember(actor, tree, {
      unitId: input.unitId,
      target: upper ? { ...person, memberships: [] } : person,
      position: input.position,
      designationValid: true,
    })
  ) {
    throw new AppError(403, FORBIDDEN);
  }

  let afterCommit: AfterLeaderChange = nothingAfter;
  const created = await prisma.$transaction(async (tx) => {
    if (upper) {
      const row = await tx.membership.findUniqueOrThrow({ where: { userId_unitId: { userId: input.userId, unitId: upper.unitId } }, select: { id: true } });
      await tx.membership.delete({ where: { id: row.id } });
      await writeAudit(tx, {
        entity: 'MEMBERSHIP',
        entityId: row.id,
        action: 'DELETE',
        actorId: actor.id,
        changes: { before: { unitId: upper.unitId, position: upper.position }, after: null },
        meta: { userId: input.userId, reason: 'MOVED_TO_TEAM', teamId: input.unitId },
      });
    }
    afterCommit = await makeRoomForLeader(tx, actor, tree, input.unitId, input.position, null, input.userId);
    const row = await tx.membership.create({
      data: { userId: input.userId, unitId: input.unitId, position: input.position, addedById: actor.id },
      select: membershipSelect,
    });
    await tx.user.update({ where: { id: input.userId }, data: { designationId: input.designationId } });
    await writeAudit(tx, {
      entity: 'MEMBERSHIP',
      entityId: row.id,
      action: 'CREATE',
      actorId: actor.id,
      changes: { before: null, after: { unitId: row.unitId, position: row.position } },
      meta: { userId: row.userId, designationId: input.designationId, teamId: row.unitId },
    });
    return row;
  });
  invalidateOrgTree();
  await afterCommit();
  return view(created);
};

export const changePosition = async (
  actor: Actor,
  tree: OrgTree,
  id: string,
  position: Position,
): Promise<MembershipView> => {
  const { membership, target } = await load(id);
  const problem = positionProblem(tree, membership.unitId, position);
  if (problem && position !== membership.position) throw new AppError(400, problem);
  if (!canChangePosition(actor, tree, target, membership, position)) {
    // Allowed but for the team Lead posts that still hang on this line post: say what to do first.
    if (leavesTeamLeadOrphaned(tree, target, membership, position) && canChangePosition(actor, tree, withoutTeamLeadPosts(tree, target), membership, position)) {
      throw new AppError(409, REMOVE_TEAM_LEAD_FIRST);
    }
    throw new AppError(403, FORBIDDEN);
  }

  let afterCommit: AfterLeaderChange = nothingAfter;
  const updated = await prisma.$transaction(async (tx) => {
    afterCommit = await makeRoomForLeader(tx, actor, tree, membership.unitId, position, membership.id, membership.userId);
    const row = await tx.membership.update({ where: { id }, data: { position }, select: membershipSelect });
    await writeAudit(tx, {
      entity: 'MEMBERSHIP',
      entityId: id,
      action: 'UPDATE',
      actorId: actor.id,
      changes: { before: { position: membership.position }, after: { position } },
      meta: { userId: membership.userId, unitId: membership.unitId },
    });
    return row;
  });
  invalidateOrgTree();
  await afterCommit();
  return view(updated);
};

export const removeMember = async (actor: Actor, tree: OrgTree, id: string): Promise<void> => {
  const { membership, target } = await load(id);
  if (!canRemoveMember(actor, tree, target, membership)) {
    if (leavesTeamLeadOrphaned(tree, target, membership, null) && canRemoveMember(actor, tree, withoutTeamLeadPosts(tree, target), membership)) {
      throw new AppError(409, REMOVE_TEAM_LEAD_FIRST);
    }
    throw new AppError(403, FORBIDDEN);
  }

  await prisma.$transaction(async (tx) => {
    await tx.membership.delete({ where: { id } });
    await onMemberRemoved(tx, { userId: membership.userId, unitId: membership.unitId, actorId: actor.id });
    await writeAudit(tx, {
      entity: 'MEMBERSHIP',
      entityId: id,
      action: 'DELETE',
      actorId: actor.id,
      changes: { before: { unitId: membership.unitId, position: membership.position }, after: null },
      meta: { userId: membership.userId },
    });
  });
  invalidateOrgTree();
};

/** The row keeps its id, so the member's history stays attached. */
export const moveMember = async (
  actor: Actor,
  tree: OrgTree,
  id: string,
  input: MoveMemberInput,
): Promise<MembershipView> => {
  const { membership, target } = await load(id);
  if (!canMoveMember(actor, tree, target, membership, input.unitId)) throw new AppError(403, FORBIDDEN);
  const dest = tree.get(input.unitId);
  if (!dest || !dest.isActive || dest.type !== 'TEAM') throw new AppError(400, 'Choose an open team');
  if (membership.position !== 'MEMBER') throw new AppError(400, 'Change the position to Member before moving');
  if (membership.unitId === input.unitId) throw new AppError(400, 'The member is already in this team');

  const moved = await prisma.$transaction(async (tx) => {
    const clash = await tx.membership.findFirst({
      where: { userId: membership.userId, unitId: input.unitId },
      select: { id: true },
    });
    if (clash) throw new AppError(409, 'The member already belongs to this team');
    const row = await tx.membership.update({
      where: { id },
      data: { unitId: input.unitId },
      select: membershipSelect,
    });
    await writeAudit(tx, {
      entity: 'MEMBERSHIP',
      entityId: id,
      action: 'UPDATE',
      actorId: actor.id,
      changes: { before: { unitId: membership.unitId }, after: { unitId: input.unitId } },
      meta: { userId: membership.userId, kind: 'MOVE' },
    });
    await onMemberMoved(tx, { userId: membership.userId, fromUnitId: membership.unitId, toUnitId: input.unitId, actorId: actor.id });
    return row;
  });
  invalidateOrgTree();
  return view(moved);
};

export type CandidateView = {
  id: string;
  employeeId: string;
  fullName: string;
  /** ADR 0146: Head or Deputy of an Operation service line. */
  isManager: boolean;
  /** ADR 0146: the name of an Operation team the person leads (first by name), or null. */
  leadsTeam: string | null;
};

/**
 * Search of active users. The Super Admin finds anyone, to add them. ADR 0102 §9: a Manager choosing a team's Lead
 * (`teamId`) finds only that team's own members; nobody else may search.
 */
export const searchCandidates = async (actor: Actor, tree: OrgTree, q: string, teamId?: string): Promise<CandidateView[]> => {
  if (!canAddPeople(actor) && !(teamId && canChangeLead(actor, tree, teamId))) throw new AppError(403, ADD_PEOPLE_ONLY);
  const rows = await prisma.user.findMany({
    where: {
      accountStatus: 'ACTIVE',
      deletedAt: null,
      AND: [
        ...(canAddPeople(actor) ? [] : [{ memberships: { some: { unitId: teamId, position: { not: 'HEAD' as const } } } }]),
        { OR: [{ fullName: { contains: q, mode: 'insensitive' as const } }, { employeeId: { contains: q, mode: 'insensitive' as const } }] },
      ],
    },
    select: { id: true, employeeId: true, fullName: true, memberships: { select: { unitId: true, position: true, unit: { select: { name: true } } } } },
    orderBy: { fullName: 'asc' },
    take: 20,
  });
  return rows.map(({ memberships, ...u }) => ({
    ...u,
    isManager: holdsOpsLinePost(tree, memberships),
    leadsTeam: memberships.filter((m) => isOpsTeamHead(tree, m)).map((m) => m.unit.name).sort((a, b) => a.localeCompare(b))[0] ?? null,
  }));
};
