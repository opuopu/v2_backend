import { requireKept } from '../File/file.retention';
import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import {
  canChangeIssueStatus,
  canCreateIssue,
  canResolveIssue,
  canSeeIssue,
  canSeeProject,
  hasTool,
  isWriter,
} from '../../authz/rules';
import type { Actor, IssueRef, OrgTree } from '../../authz/types';
import { leadsOperation, workScope } from '../Work/work.access';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { safeUserSelect, toSafeUser } from '../../lib/safeUser';
import { NOTIFICATION_TYPE, type NotificationType } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { projectNotice } from '../Work/work.notify';
import { REF_PROFILE_SELECT, refOf } from '../Project/project.service';
import { postIssueLine, postStatusLine } from './issue.chat';
import type { ChangeStatusInput, CreateIssueInput, UpdateIssueInput } from './issue.validation';
import { checkIssueFiles, PROOF_IMAGE_NEEDED, saveIssueFiles } from './issue.files';
import { registerDownloadCheck } from '../File/file.service';
import { getOrgTree } from '../../authz/orgTree';
import { projectWhere } from '../Work/work.access';
import { hasAssigneeWhere } from '../Work/work.assignees';
import { canSeeOffPortal, offPortalMayChange, offPortalRecipients } from './issue.offportal';

const FORBIDDEN = 'You are not allowed to do this';
const NOT_FOUND = 'Issue not found';

type Tx = Prisma.TransactionClient;

// ───────────────────────── Shapes ─────────────────────────

const projectSelect = {
  id: true,
  orderNumber: true,
  profileName: true,
  clientUserId: true,
  category: true,
  instructionUrl: true,
  valueCents: true,
  deadlineAt: true,
  teamId: true,
  serviceLineId: true,
  salesPersonId: true,
  profile: REF_PROFILE_SELECT,
  serviceLine: { select: { name: true } },
  assignees: { select: { userId: true } },
  orders: { where: hasAssigneeWhere, select: { assignees: { select: { userId: true } } } }, // ADR 0155: every member
  extraTeams: { select: { teamId: true } }, // ADR 0142
} satisfies Prisma.ProjectSelect;

type ProjectRow = Prisma.ProjectGetPayload<{ select: typeof projectSelect }>;

export const issueSelect = {
  id: true,
  orderNumber: true,
  projectId: true,
  sbu: true,
  profileName: true,
  clientName: true,
  category: true,
  screenshotUrl: true,
  instructionUrl: true,
  documentUrl: true,
  valueCents: true,
  deadlineAt: true,
  summary: true,
  pmAction: true,
  status: true,
  riskLevel: true,
  serviceLineId: true,
  teamId: true,
  createdById: true,
  statusChangedAt: true,
  version: true,
  offPortal: true,
  members: { select: { userId: true } },
  createdAt: true,
  updatedAt: true,
  createdBy: { select: safeUserSelect },
  statusChangedBy: { select: safeUserSelect },
  project: {
    select: {
      teamId: true,
      serviceLineId: true,
      salesPersonId: true,
      profile: REF_PROFILE_SELECT,
      assignees: { select: { userId: true } },
      orders: { where: hasAssigneeWhere, select: { assignees: { select: { userId: true } } } }, // ADR 0155: every member
      currentOrder: { select: { assignees: { select: { userId: true } } } },
      extraTeams: { select: { teamId: true } }, // ADR 0142: read only by leadsExtraTeam
    },
  },
} satisfies Prisma.IssueEntrySelect;

type IssueRow = Prisma.IssueEntryGetPayload<{ select: typeof issueSelect }>;
/** An issue's project; its order assignees are read only for notices. */
type IssueProject = Omit<NonNullable<IssueRow['project']>, 'orders'>;

const projectRef = refOf;

/**
 * An issue's project as the rules see it. Its extra teams are left out on purpose: on an issue an extra team counts
 * only through its Leader (`leadsExtraTeam`); its plain members keep the rights they had before (ADR 0142 follow-up).
 */
const issueProjectRef = (p: IssueProject) => {
  const { extraTeams: _extra, ...rest } = p;
  return projectRef(rest);
};

/**
 * ADR 0142 follow-up: the actor is the Leader of an extra Operation team of the issue's project, or the Operation
 * Manager above it, so they see, edit and resolve the issue as the main team's Leader does (`leadsOperation`).
 */
export const leadsExtraTeam = (actor: Actor, tree: OrgTree, project: { teamId: string | null; extraTeams?: { teamId: string }[] } | null | undefined): boolean => {
  const extra = (project?.extraTeams ?? []).map((t) => t.teamId).filter((t) => t !== project?.teamId);
  if (extra.length === 0) return false;
  const scope = workScope(actor, tree);
  return extra.some((t) => leadsOperation(scope, t));
};

/**
 * ADR 0130: an issue with a project goes to the project's current team and service line, even when the stored row
 * is older than a team change. The line column cannot be empty, so the stored one stays when the project has none.
 */
const routeOf = (row: Pick<IssueRow, 'teamId' | 'serviceLineId'> & { project: IssueProject | null }) =>
  row.project
    ? { teamId: row.project.teamId, serviceLineId: row.project.serviceLineId ?? row.serviceLineId }
    : { teamId: row.teamId, serviceLineId: row.serviceLineId };

export const issueRef = (row: IssueRow): IssueRef => ({
  ...routeOf(row),
  project: row.project ? issueProjectRef(row.project) : null,
});

/** The row for the screen. `statusChangedBy` is the person who made the last status change (ADR 0024). */
export const view = (row: IssueRow) => {
  const { createdBy, statusChangedBy, project: _project, ...rest } = row;
  return { ...rest, createdBy: toSafeUser(createdBy), statusChangedBy: statusChangedBy ? toSafeUser(statusChangedBy) : null };
};

// ───────────────────────── Autofill ─────────────────────────

/** The project for an Order ID, only when the person may see it. Anything else counts as "not in the sheet". */
const findProject = async (actor: Actor, tree: OrgTree, orderNumber: string): Promise<ProjectRow | null> => {
  const project = await prisma.project.findUnique({ where: { orderNumber }, select: projectSelect });
  return project && canSeeProject(actor, tree, projectRef(project)) ? project : null;
};

const fromProject = (p: ProjectRow) => ({
  projectId: p.id,
  sbu: p.serviceLine?.name ?? null,
  profileName: p.profileName,
  clientName: p.clientUserId,
  category: p.category,
  instructionUrl: p.instructionUrl,
  valueCents: p.valueCents,
  deadlineAt: p.deadlineAt,
  teamId: p.teamId,
  serviceLineId: p.serviceLineId,
});

export const autofill = async (actor: Actor, tree: OrgTree, orderNumber: string) => {
  const project = await findProject(actor, tree, orderNumber);
  return project ? { found: true, values: fromProject(project) } : { found: false, values: null };
};

const requireServiceLine = (tree: OrgTree, id: string | undefined): string => {
  if (!id || tree.get(id)?.type !== 'SERVICE_LINE') throw new AppError(400, 'Pick the service line');
  return id;
};

// ───────────────────────── Notifications ─────────────────────────

/** The project's assignees: its ProjectAssignee rows and every member of each of its orders (ADR 0155). */
const assigneeIdsOf = (p: { assignees: { userId: string }[]; orders: { assignees: { userId: string }[] }[] } | null | undefined): string[] =>
  p ? [...p.assignees.map((a) => a.userId), ...p.orders.flatMap((o) => o.assignees.map((a) => a.userId))] : [];

/** The service line's Manager, every member of the team (Leader included) and the project's assignees, never the actor (ADR 0019). */
export const recipientsFor = async (
  issue: { serviceLineId: string; teamId: string | null },
  assigneeIds: string[],
  extra: string[],
  actorId: string,
): Promise<string[]> => {
  const leaders = await prisma.membership.findMany({
    where: {
      OR: [
        { unitId: issue.serviceLineId, position: 'HEAD' },
        ...(issue.teamId ? [{ unitId: issue.teamId }] : []),
      ],
    },
    select: { userId: true },
  });
  const all = [...leaders.map((l) => l.userId), ...assigneeIds, ...extra];
  return [...new Set(all)].filter((id) => id !== actorId);
};

/**
 * ADR 0102 §16: a plain member of the project's Operation team sees only the issues of projects assigned to them
 * (an order of theirs, a helper, or standing in for the Leader). True when the issue must stay hidden from them.
 */
const hiddenFromMember = async (actor: Actor, tree: OrgTree, project: { id: string; teamId: string | null } | null): Promise<boolean> => {
  if (!project?.teamId) return false;
  const scope = workScope(actor, tree);
  if (!scope.opsMemberTeams.has(project.teamId)) return false;
  return (await prisma.project.count({ where: { AND: [{ id: project.id }, projectWhere(scope)] } })) === 0;
};

/** Drops the recipients who may not see the issue (ADR 0024), so a notification never names a hidden issue. */
const whoCanSee = async (tree: OrgTree, issue: IssueRef, createdById: string, ids: string[], projectId: string | null): Promise<string[]> => {
  if (ids.length === 0) return ids;
  const users = await prisma.user.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      systemRole: true,
      accountStatus: true,
      deletedAt: true,
      memberships: { select: { unitId: true, position: true } },
    },
  });
  const actors: Actor[] = users
    .map((u) => ({ ...u, deleted: u.deletedAt !== null, toolPermissions: [], isComplaintManager: false }))
    .filter((a) => canSeeIssue(a, tree, issue, createdById));
  const project = projectId ? { id: projectId, teamId: issue.project?.teamId ?? null } : null;
  const hidden = await Promise.all(actors.map((a) => hiddenFromMember(a, tree, project)));  return actors.filter((_, i) => !hidden[i]).map((a) => a.id);
};

// ───────────────────────── Reads ─────────────────────────

/** ADR 0128: an issue raised without a project is also seen by its assigned team's Lead and members. */
const seesRow = (actor: Actor, tree: OrgTree, row: IssueRow): boolean =>
  row.offPortal ? canSeeOffPortal(actor, tree, row) : canSeeIssue(actor, tree, issueRef(row), row.createdById) || leadsExtraTeam(actor, tree, row.project);

const loadIssue = async (actor: Actor, tree: OrgTree, id: string): Promise<IssueRow> => {
  const row = await prisma.issueEntry.findUnique({ where: { id }, select: issueSelect });
  if (!row || !seesRow(actor, tree, row)) throw new AppError(404, NOT_FOUND);
  const extraLead = !row.offPortal && leadsExtraTeam(actor, tree, row.project);
  if (!extraLead && await hiddenFromMember(actor, tree, row.projectId && row.project ? { id: row.projectId, teamId: row.project.teamId } : null)) throw new AppError(404, NOT_FOUND);
  return row;
};

export const getIssue = async (actor: Actor, tree: OrgTree, id: string) => present(actor, tree, await loadIssue(actor, tree, id));

export const listActivities = async (actor: Actor, tree: OrgTree, id: string) => {
  await loadIssue(actor, tree, id);
  const rows = await prisma.issueActivity.findMany({
    where: { issueId: id },
    orderBy: { id: 'asc' },
    take: 500,
    select: { id: true, type: true, note: true, meta: true, createdAt: true, actor: { select: safeUserSelect } },
  });
  return rows.map((r) => ({ ...r, actor: toSafeUser(r.actor) }));
};

// ───────────────────────── Writes ─────────────────────────

export type WriteResult = { ok: true; issue: ReturnType<typeof present> } | { ok: false; current: ReturnType<typeof present> };

export const createIssue = async (actor: Actor, tree: OrgTree, input: CreateIssueInput) => {
  const project = await findProject(actor, tree, input.orderNumber);
  if (!canCreateIssue(actor, tree, project ? projectRef(project) : null)) throw new AppError(403, FORBIDDEN);

  // Typed values win over autofill, except the fields that always follow the project.
  const auto = project ? fromProject(project) : null;
  const clientName = input.clientName ?? auto?.clientName;
  if (!clientName) throw new AppError(400, 'Enter the client');
  const serviceLineId = auto?.serviceLineId ?? requireServiceLine(tree, input.serviceLineId);

  const data = {
    orderNumber: input.orderNumber,
    summary: input.summary,
    clientName,
    projectId: auto?.projectId ?? null,
    sbu: auto?.sbu ?? null,
    profileName: input.profileName ?? auto?.profileName ?? null,
    category: input.category ?? auto?.category ?? null,
    instructionUrl: input.instructionUrl ?? auto?.instructionUrl ?? null,
    valueCents: auto?.valueCents ?? null,
    deadlineAt: auto?.deadlineAt ?? null,
    teamId: auto?.teamId ?? null,
    serviceLineId,
    pmAction: input.pmAction ?? null,
    screenshotUrl: input.screenshotUrl ?? null,
    documentUrl: input.documentUrl ?? null,
    riskLevel: input.riskLevel ?? 'LOW',
    createdById: actor.id,
  };
  const recipients = await whoCanSee(
    tree,
    { teamId: data.teamId, serviceLineId: data.serviceLineId, project: project ? projectRef(project) : null },
    actor.id,
    await recipientsFor(data, assigneeIdsOf(project), [], actor.id),
    data.projectId ?? null,
  );

  const { row, publish } = await prisma.$transaction(async (tx) => {
    const created = await tx.issueEntry.create({ data, select: issueSelect });
    await tx.issueActivity.create({ data: { issueId: created.id, type: 'ISSUE_CREATED', actorId: actor.id } });
    await writeAudit(tx, {
      entity: 'ISSUE',
      entityId: created.id,
      action: 'CREATE',
      actorId: actor.id,
      changes: { orderNumber: data.orderNumber, linked: data.projectId !== null },
    });
    const sent = await notify(tx, recipients, NOTIFICATION_TYPE.ISSUE_RAISED, {
      issueId: created.id,
      orderNumber: data.orderNumber,
    });
    return { row: created, publish: sent.publish };
  });
  await publish();
  await postIssueLine(row);
  return present(actor, tree, row);
};

/** Fields the person may edit: who raised it, with ISSUE_CREATE, or someone who may resolve it, with ISSUE_UPDATE. */
const canEdit = (actor: Actor, tree: OrgTree, row: IssueRow): boolean =>
  isWriter(actor) &&
  ((row.createdById === actor.id && hasTool(actor, 'ISSUE_CREATE')) ||
    ((canResolveIssue(actor, tree, issueRef(row), row.createdById) || (!row.offPortal && leadsExtraTeam(actor, tree, row.project))) && hasTool(actor, 'ISSUE_UPDATE')));

/**
 * The row as the caller sees it, with two flags so the screen can hide what the server would refuse:
 * whether they may edit the cells, and whether they may change the status (given a note).
 */
/**
 * ADR 0102 §16 (narrows ADR 0046): a note, and the Leader of the project's Operation team, the Operation Manager
 * above it, a Super Admin, or (2026-12-31) any member of the project's Operation team, to any status. The person
 * who raised it may cancel it while it is Open. An issue with no project keeps the old rule.
 */
export const mayChangeStatus = (
  actor: Actor,
  tree: OrgTree,
  row: OffFields,
  note: string | null | undefined,
  to?: string,
): boolean => {
  if (!note || !note.trim()) return false;
  // ADR 0128: the line's managers and the assigned team's Lead route it; assigned members start work.
  if (row.offPortal) return offPortalMayChange(actor, tree, { ...row, offPortal: true }, to);
  const ref: IssueRef = { ...routeOf(row), project: row.project ? issueProjectRef(row.project) : null };
  // ADR 0142 follow-up: the Leader of an extra Operation team acts as the main team's Leader does.
  const extraLead = isWriter(actor) && leadsExtraTeam(actor, tree, row.project);
  // 2026-12-31: a member of the project's Operation team (main or extra) moves the issue to any status, as a Leader does.
  const opsMember = isWriter(actor) && !!row.project && [row.project.teamId, ...(row.project.extraTeams ?? []).map((t) => t.teamId)].some((t) => !!t && workScope(actor, tree).opsMemberTeams.has(t));
  if (opsMember && canResolveIssue(actor, tree, ref, row.createdById)) return true;
  if (!extraLead && !canResolveIssue(actor, tree, ref, row.createdById)) return false;
  if (actor.systemRole === 'SUPER_ADMIN') return true;
  if (row.createdById === actor.id && row.status === 'OPEN' && (to === undefined || to === 'CANCELLED')) return true;
  if (!row.project) return canChangeIssueStatus(actor, tree, ref, note, row.createdById);
  if (row.status === 'OPEN' && to === 'WIP' && isWriter(actor) && !!row.project.currentOrder?.assignees.some((a) => a.userId === actor.id)) return true;
  return extraLead || (isWriter(actor) && leadsOperation(workScope(actor, tree), row.project.teamId));
};

type OffFields = Pick<IssueRow, 'createdById' | 'status' | 'teamId' | 'serviceLineId'> & { project: IssueProject | null } & { offPortal?: boolean; members?: { userId: string }[] | null };

const ISSUE_STATUSES = ['OPEN', 'WIP', 'RESOLVED', 'CANCELLED', 'DISPUTE'] as const;

/** The statuses this person may move the issue to (the raiser of an Open issue may only cancel it). */
export const statusChoices = (
  actor: Actor,
  tree: OrgTree,
  row: OffFields,
): string[] => ISSUE_STATUSES.filter((s) => s !== row.status && mayChangeStatus(actor, tree, row, 'note', s));

export const present = (actor: Actor, tree: OrgTree, row: IssueRow) => {
  const choices = statusChoices(actor, tree, row);
  return { ...view(row), canEdit: canEdit(actor, tree, row), canChangeStatus: choices.length > 0, statusChoices: choices };
};

const current = async (tx: Tx, actor: Actor, tree: OrgTree, id: string) =>
  present(actor, tree, (await tx.issueEntry.findUnique({ where: { id }, select: issueSelect }))!);

export const updateIssue = async (actor: Actor, tree: OrgTree, id: string, input: UpdateIssueInput): Promise<WriteResult> => {
  const row = await loadIssue(actor, tree, id);
  if (!canEdit(actor, tree, row)) throw new AppError(403, FORBIDDEN);
  if (row.projectId && input.serviceLineId) throw new AppError(400, 'The service line follows the project');

  const { version, orderNumber, serviceLineId, ...typed } = input;
  const data: Prisma.IssueEntryUncheckedUpdateManyInput = {};
  for (const [key, value] of Object.entries(typed)) if (value !== undefined) (data as Record<string, unknown>)[key] = value;

  if (orderNumber !== undefined && orderNumber !== row.orderNumber) {
    // A new Order ID re-links the row and refreshes the columns that always follow the project.
    const project = await findProject(actor, tree, orderNumber);
    const auto = project ? fromProject(project) : null;
    Object.assign(data, {
      orderNumber,
      projectId: auto?.projectId ?? null,
      sbu: auto?.sbu ?? null,
      valueCents: auto?.valueCents ?? null,
      deadlineAt: auto?.deadlineAt ?? null,
      teamId: auto?.teamId ?? null,
      serviceLineId: auto?.serviceLineId ?? requireServiceLine(tree, serviceLineId ?? row.serviceLineId),
    });
  } else if (serviceLineId !== undefined) {
    data.serviceLineId = requireServiceLine(tree, serviceLineId);
  }

  return prisma.$transaction(async (tx) => {
    const done = await tx.issueEntry.updateMany({
      where: { id, version },
      data: { ...data, version: { increment: 1 } },
    });
    if (done.count === 0) return { ok: false as const, current: await current(tx, actor, tree, id) };
    await tx.issueActivity.create({
      data: { issueId: id, type: 'ISSUE_UPDATED', actorId: actor.id, meta: { fields: Object.keys(data) } },
    });
    await writeAudit(tx, {
      entity: 'ISSUE',
      entityId: id,
      action: 'UPDATE',
      actorId: actor.id,
      changes: { fields: Object.keys(data) },
    });
    return { ok: true as const, issue: await current(tx, actor, tree, id) };
  });
};

export const changeStatus = async (actor: Actor, tree: OrgTree, id: string, input: ChangeStatusInput): Promise<WriteResult> => {
  const row = await loadIssue(actor, tree, id);
  if (!mayChangeStatus(actor, tree, row, input.note, input.status)) throw new AppError(403, FORBIDDEN);
  if (input.status === row.status) throw new AppError(400, 'The status is already ' + row.status);
  // ADR 0080: Resolved needs proof: the note (required for every change) and at least one image.
  if (input.status === 'RESOLVED' && input.attachments.length === 0) throw new AppError(400, PROOF_IMAGE_NEEDED);
  checkIssueFiles(actor.id, input.attachments);

  const recipients = row.offPortal
    ? await offPortalRecipients(row, actor.id)
    : await whoCanSee(
        tree,
        issueRef(row),
        row.createdById,
        await recipientsFor(
          routeOf(row),
          assigneeIdsOf(row.project),
          row.project?.salesPersonId ? [row.project.salesPersonId] : [],
          actor.id,
        ),
        row.projectId,
      );

  const result = await prisma.$transaction(async (tx) => {
    const done = await tx.issueEntry.updateMany({
      where: { id, version: input.version },
      data: {
        status: input.status,
        statusChangedAt: new Date(),
        statusChangedById: actor.id,
        version: { increment: 1 },
      },
    });
    if (done.count === 0) return { ok: false as const, current: await current(tx, actor, tree, id) };
    const activity = await tx.issueActivity.create({
      data: {
        issueId: id,
        type: 'STATUS_CHANGE',
        note: input.note,
        meta: { from: row.status, to: input.status },
        actorId: actor.id,
      },
      select: { id: true },
    });
    await saveIssueFiles(tx, id, actor.id, input.attachments, activity.id);
    // ADR 0033: a note in the project's My Work history.
    if (row.projectId) {
      const now = new Date();
      await tx.workEvent.create({
        data: { projectId: row.projectId, type: 'ISSUE_STATUS', actorId: actor.id, meta: { issueId: id, from: row.status, to: input.status, note: input.note }, createdAt: now },
      });
      await tx.project.update({ where: { id: row.projectId }, data: { workActivityAt: now } });
    }
    await writeAudit(tx, {
      entity: 'ISSUE',
      entityId: id,
      action: input.status === 'RESOLVED' ? 'RESOLVE' : 'STATUS_CHANGE',
      actorId: actor.id,
      changes: { status: { from: row.status, to: input.status } },
    });
    const type: NotificationType = NOTIFICATION_TYPE.ISSUE_STATUS_CHANGED;
    const extra = { issueId: id, orderNumber: row.orderNumber, from: row.status, to: input.status, ...(row.offPortal ? { projectId: null, clientName: row.clientName, url: `/issues?issue=${id}` } : {}) };
    // ADR 0043: an issue on a project tells everyone active on both sides of it, the actor excepted.
    const sent = row.projectId
      ? await projectNotice(tx, tree, row.projectId, { type, to: ['OPERATION', 'SALES'], fromSide: null, actorId: actor.id, popup: true, status: input.status, extra })
      : await notify(tx, recipients, type, extra);
    return { ok: true as const, issue: await current(tx, actor, tree, id), publish: sent.publish };
  });
  if (result.ok) {
    await result.publish();
    await postStatusLine({
      issueId: id,
      projectId: row.projectId,
      orderNumber: row.orderNumber,
      actorId: actor.id,
      from: row.status,
      to: input.status,
      note: input.note,
      version: input.version + 1,
    });
  }
  return result.ok ? { ok: true, issue: result.issue } : result;
};

export const addComment = async (actor: Actor, tree: OrgTree, id: string, note: string) => {
  await loadIssue(actor, tree, id);
  if (!isWriter(actor)) throw new AppError(403, FORBIDDEN);
  const activity = await prisma.issueActivity.create({
    data: { issueId: id, type: 'COMMENT', note, actorId: actor.id },
    select: { id: true, type: true, note: true, createdAt: true },
  });
  return activity;
};

// ADR 0080: an issue's file opens for everyone who sees the issue (the Issues page rule or the issue rule); before it
// is saved on an issue, only for the uploader.
registerDownloadCheck('ISSUE_ATTACHMENT', async (actor, file) => {
  const att = await prisma.issueAttachment.findUnique({ where: { key: file.key }, select: { issueId: true, removedAt: true } });
  if (!att) return actor.id === file.uploaderId;
  requireKept(att.removedAt);
  const tree = await getOrgTree();
  const row = await prisma.issueEntry.findUnique({ where: { id: att.issueId }, select: issueSelect });
  if (!row) return false;
  const project = row.projectId && row.project ? { id: row.projectId, teamId: row.project.teamId } : null;
  if (seesRow(actor, tree, row) && !(await hiddenFromMember(actor, tree, project))) return true;
  if (!row.projectId) return false;
  return (await prisma.project.count({ where: { AND: [{ id: row.projectId }, projectWhere(workScope(actor, tree))] } })) > 0;
});
