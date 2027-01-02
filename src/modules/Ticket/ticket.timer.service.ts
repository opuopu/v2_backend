import type { Prisma } from '../../../generated/prisma/client';
import { getOrgTree } from '../../authz/orgTree';
import { ancestorsOf } from '../../authz/rules';
import type { OrgTree } from '../../authz/types';
import { features } from '../../config/features';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { NOTIFICATION_TYPE } from '../Notification/notification.constant';
import { notify } from '../Notification/notification.service';
import { durationText, TICKET_NAME } from './ticket.constant';
import { OPENED_AT_REMINDER, readHours, ROLE_LABEL, TICKET_STEPS, type StepDef, type StepTarget } from './ticket.hours';
import { assigneesSelect } from '../Work/work.assignees';
import { leadBackupsOf, opsLeadsOf, opsTeamOf, opsTicketTeamsOf, ownerOf, ownersOf, ownerSelect, salesLeadsOf } from './ticket.owner';

// T-291 / ADR 0060 §6.2: the minute job. For each open ticket it works out, from the `sla.*` hours read on this run,
// which reminder and escalation steps are due. Each due step claims its `ticket_steps` row (unique per ticket + step)
// in the same transaction as its notice, log line and audit row, so a second run or a second worker skips it.
// Timers count from `openedAt` and keep running between shifts. A Sales ticket whose profile nobody holds sends its
// reminder to the Sales Lead at once instead of waiting for the hour.

type Tx = Prisma.TransactionClient;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const timerSelect = {
  ...ownerSelect,
  projectId: true,
  orderId: true,
  itemId: true,
  type: true,
  openedAt: true,
  dueAt: true,
  project: { select: { teamId: true, name: true, clientUserId: true } },
  steps: { select: { step: true } },
  order: { select: { assigneeId: true, deliveredByTeamId: true, assignee: { select: { fullName: true } }, assignees: assigneesSelect, orderNumber: true, orderKey: true } },
} as const;
type TimerRow = Prisma.TicketGetPayload<{ select: typeof timerSelect }>;

type Pending = { def: StepDef; hours: number; at: Date; immediate?: boolean };

/** The steps of this ticket not yet fired, in order, each with the time it falls due under today's hours. */
export const pendingSteps = (t: Pick<TimerRow, 'type' | 'openedAt' | 'steps'>, hours: Map<string, number>): Pending[] => {
  const defs = TICKET_STEPS[t.type] ?? [];
  if (defs.length === 0) return [];
  const fired = new Set(t.steps.map((x) => x.step));
  const base = t.openedAt.getTime() - (OPENED_AT_REMINDER.has(t.type) ? hours.get(defs[0].key)! * HOUR : 0);
  return defs.filter((d) => !fired.has(d.step)).map((def) => ({ def, hours: hours.get(def.key)!, at: new Date(base + hours.get(def.key)! * HOUR) }));
};

const activeUser = { accountStatus: 'ACTIVE' as const, deletedAt: null };

/** The Operation Manager: the Head of the service line (Operation sub-department) above the team. */
const opsManagersOf = async (tx: Tx, tree: OrgTree, teamId: string | null): Promise<string[]> => {
  if (!teamId || !tree.has(teamId)) return [];
  const line = ancestorsOf(tree, teamId).find((u) => u.id !== teamId && u.type === 'SERVICE_LINE');
  if (!line) return [];
  const rows = await tx.membership.findMany({ where: { unitId: line.id, position: 'HEAD', user: activeUser }, select: { userId: true } });
  return rows.map((r) => r.userId);
};

/** Department Managers above the team (ADR 0036: Sales and BDT): they receive escalations only. */
const departmentManagersOf = async (tx: Tx, tree: OrgTree, teamId: string | null): Promise<string[]> => {
  if (!teamId || !tree.has(teamId)) return [];
  const depts = ancestorsOf(tree, teamId).filter((u) => u.type === 'DEPARTMENT').map((u) => u.id);
  if (depts.length === 0) return [];
  const rows = await tx.membership.findMany({ where: { unitId: { in: depts }, position: 'MANAGER', user: activeUser }, select: { userId: true } });
  return rows.map((r) => r.userId);
};

/** "2 days" for whole days of 48 h and more, else "24 h" (v4 UI wording, Notifications: Client update due). */
const daysText = (minutes: number): string => (minutes >= 48 * 60 && minutes % (24 * 60) === 0 ? `${minutes / (24 * 60)} days` : durationText(minutes));

/** T-298: the system tickets' own bell lines and push titles (v4 UI wording, Notifications); the same at each step. */
const SYSTEM_NOTICE: Record<string, (v: { client: string; order: string; minutes: number }) => { text: string; title: string }> = {
  NEW_ORDER_UNASSIGNED: (v) => ({ text: `Order #${v.order} on ${v.client} has not been assigned for ${durationText(v.minutes)}`, title: 'Order not assigned' }),
  NO_DAILY_LOG: (v) => ({ text: `No daily log on ${v.client} for ${durationText(v.minutes)}. Add one now.`, title: 'Daily log due' }),
  CLIENT_UPDATE_DUE: (v) => ({ text: `${v.client} has had no update for ${daysText(v.minutes)}`, title: 'Client update due' }),
};

type Outcome = 'fired' | 'skipped' | 'closed';

/** Fires one step in one transaction. `nextAt` is the time of the step after it (the ticket's new dueAt). */
const fireStep = async (tree: OrgTree, ticketId: string, p: Pending, nextAt: Date | null, now: Date): Promise<Outcome> => {
  const reminder = p.def.step === 'REMINDER';
  const done = await prisma.$transaction(async (tx) => {
    const t = await tx.ticket.findFirst({ where: { id: ticketId, status: 'OPEN' }, select: timerSelect });
    if (!t) return 'closed' as const;
    // Who it goes to, at this moment (after a take over, the new holder).
    const to = new Set<string>();
    let label: string;
    if (reminder) {
      const owner = await ownerOf(tx, t);
      if (p.immediate && owner.via !== 'SALES_LEAD') return 'skipped' as const;
      for (const id of owner.userIds) to.add(id);
      label = owner.name ?? (owner.via === 'SALES_LEAD' ? 'Sales Lead' : 'Ops Lead');
    } else {
      const salesTeam = t.profile?.salesTeamId ?? null;
      const opsTeam = opsTeamOf(t);
      for (const target of p.def.to as Exclude<StepTarget, 'OWNER'>[]) {
        if (target === 'SALES_LEAD') {
          for (const lead of salesTeam ? ((await salesLeadsOf(tx, [salesTeam])).get(salesTeam) ?? []) : []) to.add(lead.id);
        } else if (target === 'OPS_MANAGER') {
          // 2026-12-30: on an assigned order, the Manager of the assignee's team's service line (ADR 0142 follow-up; ADR 0155: the members' team).
          const personTeam = (await opsTicketTeamsOf(tx, [t])).get(t.id) ?? opsTeam;
          for (const id of await opsManagersOf(tx, tree, personTeam)) to.add(id);
        } else {
          const lead = opsTeam ? (await (target === 'OPS_LEAD_BACKUP' ? leadBackupsOf : opsLeadsOf)(tx, [opsTeam], now)).get(opsTeam) : undefined;
          if (lead) to.add(lead.id);
        }
      }
      for (const id of await departmentManagersOf(tx, tree, t.ownerSide === 'SALES' ? salesTeam : opsTeam)) to.add(id);
      label = p.def.to.map((x) => ROLE_LABEL[x as Exclude<StepTarget, 'OWNER'>]).join(' and ');
    }
    const userIds = [...to];
    // A ticket opened at its reminder time counts from that much earlier (Client update due: 2 days, not 0 min).
    const counted = OPENED_AT_REMINDER.has(t.type) ? p.hours * 60 : 0;
    const afterMinutes = p.immediate ? Math.max(0, Math.round((now.getTime() - t.openedAt.getTime()) / MINUTE + counted)) : Math.round(p.hours * 60);
    const hoursText = durationText(afterMinutes);

    // Claim the step before writing anything else: a row already there means another run fired it.
    const claimed = await tx.ticketStep.createMany({
      data: [{ ticketId, step: p.def.step, firedAt: now, meta: { hours: p.hours, afterMinutes, notifiedUserIds: userIds, ...(p.immediate ? { immediate: true } : {}) } }],
      skipDuplicates: true,
    });
    if (claimed.count === 0) return 'skipped' as const;

    const name = TICKET_NAME[t.type];
    const client = t.project.clientUserId;
    const line = reminder ? `Reminder sent to ${label} · ${hoursText}` : `Escalated to ${label} · ${hoursText}`;
    const toRole = reminder ? null : p.def.to.join(',');
    await tx.workEvent.create({
      data: {
        projectId: t.projectId,
        itemId: t.itemId,
        orderId: t.orderId,
        type: reminder ? 'TICKET_REMINDER' : 'TICKET_ESCALATED',
        actorId: null,
        meta: { side: t.ownerSide, ticketId, type: t.type, step: p.def.step, hours: p.hours, afterMinutes, toUserIds: userIds, ...(toRole ? { toRole } : {}), line },
        createdAt: now,
      },
    });
    await tx.project.update({ where: { id: t.projectId }, data: { workActivityAt: now } });
    if (!reminder) {
      await writeAudit(tx, {
        entity: 'TICKET',
        entityId: ticketId,
        action: 'ESCALATE',
        actorId: null,
        meta: { projectId: t.projectId, type: t.type, step: p.def.step, hours: p.hours, toRole, toUserIds: userIds },
      });
    }
    await tx.ticket.update({ where: { id: ticketId }, data: { dueAt: nextAt } });

    // v4 UI wording, Notifications: reminder to the owner; escalation to the next person, loud (Managers included).
    const type = reminder ? NOTIFICATION_TYPE.TICKET_REMINDER : NOTIFICATION_TYPE.TICKET_ESCALATED;
    const system = SYSTEM_NOTICE[t.type]?.({ client, order: t.order ? (t.order.orderNumber ?? t.order.orderKey) : '', minutes: afterMinutes });
    const text = system?.text ?? (reminder ? `${name} on ${client} has waited ${hoursText}. Reply now.` : `${name} on ${client} has had no answer for ${hoursText}`);
    const title = system?.title ?? (reminder ? `Reminder · ${client}` : `Escalated · ${client}`);
    return notify(
      tx,
      userIds,
      type,
      { projectId: t.projectId, itemId: t.itemId, ticketId, ticketType: t.type, step: p.def.step, hours: p.hours, text, title, projectName: t.project.name, clientName: client, time: now.toISOString() },
      { push: { userIds, notice: { title, body: text, tag: `ticket-${ticketId}-${p.def.step}`, url: `/my-work?project=${t.projectId}${t.itemId ? `&item=${t.itemId}` : ''}`, type } }, eventType: 'sla.alert' },
    );
  });
  if (typeof done === 'string') return done;
  try {
    await done.publish();
  } catch (err) {
    console.error('Sending the ticket step notice failed', ticketId, (err as Error).message);
  }
  return 'fired';
};

/**
 * One run of the minute job. `projectIds` limits the run (tests); the worker passes nothing. Returns how many steps
 * this run fired.
 */
export const runTicketTimerJob = async (now: Date = new Date(), opts: { projectIds?: string[] } = {}): Promise<{ fired: number }> => {
  const hours = await readHours();
  const tickets = await prisma.ticket.findMany({
    where: {
      status: 'OPEN',
      dueAt: { not: null },
      // T-337: no reminder or escalation from a Client update due row while FEATURE_CLIENT_UPDATES is off.
      ...(features.clientUpdates ? {} : { type: { not: 'CLIENT_UPDATE_DUE' as const } }),
      ...(opts.projectIds ? { projectId: { in: opts.projectIds } } : {}),
    },
    select: timerSelect,
    orderBy: { openedAt: 'asc' },
  });
  if (tickets.length === 0) return { fired: 0 };
  // Sales tickets still waiting on their reminder: nobody holding the profile sends it to the Sales Lead at once.
  const waiting = tickets.filter((t) => t.ownerSide === 'SALES' && TICKET_STEPS[t.type]?.[0]?.step === 'REMINDER' && !t.steps.some((x) => x.step === 'REMINDER'));
  const owners = waiting.length ? await ownersOf(prisma, waiting) : new Map();
  const tree = await getOrgTree();
  let fired = 0;
  for (const t of tickets) {
    const pending = pendingSteps(t, hours);
    const due: Pending[] = pending.filter((p) => p.at.getTime() <= now.getTime());
    const first = pending[0];
    if (first && due.length === 0 && first.def.step === 'REMINDER' && owners.get(t.id)?.via === 'SALES_LEAD') due.push({ ...first, immediate: true });
    let closed = false;
    for (const p of due) {
      const next = pending[pending.findIndex((x) => x.def.step === p.def.step) + 1]?.at ?? null;
      const outcome = await fireStep(tree, t.id, p, next, now);
      if (outcome === 'fired') fired += 1;
      if (outcome === 'closed') {
        closed = true;
        break;
      }
    }
    if (closed || due.length > 0) continue;
    // Nothing due: keep dueAt in step with today's hours (a changed setting moves it from the next minute).
    const nextAt = first?.at ?? null;
    if ((t.dueAt?.getTime() ?? null) !== (nextAt?.getTime() ?? null)) {
      await prisma.ticket.updateMany({ where: { id: t.id, status: 'OPEN' }, data: { dueAt: nextAt } });
    }
  }
  return { fired };
};
