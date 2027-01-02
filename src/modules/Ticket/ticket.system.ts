import type { Prisma } from '../../../generated/prisma/client';
import { features } from '../../config/features';
import { prisma } from '../../lib/prisma';
import { readHours, TICKET_STEPS } from './ticket.hours';
import { CLIENT_UPDATE_KINDS, closeTicketsByCause, openSystemTicket, type JobTicketType } from './ticket.service';
import { noAssigneeWhere } from '../Work/work.assignees';

// T-298 / ADR 0060 §6.2: the minute job opens and closes the three timed system tickets by itself (QC waiting is opened
// and closed by the QC actions, T-296). Each open or close is its own small transaction, so one bad order never stops
// the rest, and the partial unique index keeps one open ticket per order and type when two runs overlap.
//
//   New order not assigned  an order created with no assignee         closes on assign (or Done)
//   No daily log            In progress, 24 h after the last log      closes on a Daily log (or leaving In progress)
//                           (or after the move to In progress)
//   Client update due       2 days after the project's last client    closes on a Sales Client message or Meeting
//                           update, for the profile holder            (or Done, or Mark client updated, T-310)
//
// Orders and updates from before this job first ran never count: every timer starts no earlier than the
// `systemTickets.since` setting, written on the first run, so switching this on raises no wave of old tickets.

const HOUR = 3_600_000;
export const SINCE_KEY = 'systemTickets.since';

type Opts = { projectIds?: string[]; since?: Date };
type AfterCommit = () => Promise<void>;

/** The moment the system tickets started counting; written once, on the first run. */
export const systemTicketsSince = async (now: Date): Promise<Date> => {
  const read = async () => {
    const row = await prisma.appSetting.findUnique({ where: { key: SINCE_KEY }, select: { value: true } });
    const d = typeof row?.value === 'string' ? new Date(row.value) : null;
    return d && Number.isFinite(d.getTime()) ? d : null;
  };
  const found = await read();
  if (found) return found;
  await prisma.appSetting.createMany({ data: [{ key: SINCE_KEY, value: now.toISOString() }], skipDuplicates: true });
  return (await read()) ?? now;
};

const later = (...ds: (Date | null | undefined)[]): Date => new Date(Math.max(...ds.filter((d): d is Date => !!d).map((d) => d.getTime())));

const sendAll = async (list: AfterCommit[], id: string) => {
  for (const p of list) {
    try {
      await p();
    } catch (err) {
      console.error('Sending the system ticket event failed', id, (err as Error).message);
    }
  }
};

const open = async (o: { projectId: string; orderId: string; type: JobTicketType; openedAt: Date }, now: Date): Promise<boolean> => {
  try {
    const out = await prisma.$transaction((tx) => openSystemTicket(tx, { ...o, at: now }));
    if (!out) return false;
    await sendAll([out.publish], out.ticketId);
    return true;
  } catch (err) {
    console.error('Opening a system ticket failed', o.orderId, o.type, (err as Error).message);
    return false;
  }
};

const close = async (ids: string[], now: Date): Promise<number> => {
  let n = 0;
  for (const id of ids) {
    try {
      const sends = await prisma.$transaction((tx) => closeTicketsByCause(tx, [id], null, null, now));
      n += sends.length;
      await sendAll(sends, id);
    } catch (err) {
      console.error('Closing a system ticket failed', id, (err as Error).message);
    }
  }
  return n;
};

const firstHours = (hours: Map<string, number>, type: JobTicketType) => hours.get(TICKET_STEPS[type][0].key)!;

/** One run: closes the tickets whose cause ended, then opens the ones now due. Returns what it did. */
export const runSystemTickets = async (now: Date = new Date(), opts: Opts = {}): Promise<{ opened: number; closed: number }> => {
  const since = opts.since ?? (await systemTicketsSince(now));
  const hours = await readHours();
  const inProjects: Prisma.OrderWhereInput = opts.projectIds ? { projectId: { in: opts.projectIds } } : {};
  let opened = 0;

  // ── Close: the cause ended ──
  const openTickets = await prisma.ticket.findMany({
    where: { status: 'OPEN', type: { in: ['NEW_ORDER_UNASSIGNED', 'NO_DAILY_LOG', 'CLIENT_UPDATE_DUE'] }, ...(opts.projectIds ? { projectId: { in: opts.projectIds } } : {}) },
    select: { id: true, type: true, projectId: true, openedAt: true, order: { select: { opsStage: true, lastLogAt: true, _count: { select: { assignees: true } } } } },
  });
  // T-310: "Mark client updated" (a CLIENT_UPDATED log line) counts as a client update too.
  const updatesAfter = async (projectId: string, at: Date) =>
    (await prisma.workItem.count({ where: { projectId, fromSide: 'SALES', kind: { in: [...CLIENT_UPDATE_KINDS] }, cancelledAt: null, createdAt: { gte: at } } })) > 0 ||
    (await prisma.workEvent.count({ where: { projectId, type: 'CLIENT_UPDATED', createdAt: { gte: at } } })) > 0;
  const toClose: string[] = [];
  for (const t of openTickets) {
    const o = t.order;
    if (!o || o.opsStage === 'DONE' || o.opsStage === 'DELIVERED') toClose.push(t.id);
    else if (t.type === 'NEW_ORDER_UNASSIGNED' && o._count.assignees > 0) toClose.push(t.id);
    else if (t.type === 'NO_DAILY_LOG' && (o.opsStage !== 'IN_PROGRESS' || (o.lastLogAt && o.lastLogAt >= t.openedAt))) toClose.push(t.id);
    else if (t.type === 'CLIENT_UPDATE_DUE' && (await updatesAfter(t.projectId, t.openedAt))) toClose.push(t.id);
  }
  const closed = await close(toClose, now);

  // ── New order not assigned: an order made since the job started, never assigned, with no such ticket yet ──
  const fresh = await prisma.order.findMany({
    where: { ...inProjects, ...noAssigneeWhere, opsStage: { notIn: ['DELIVERED', 'DONE'] }, createdAt: { gte: since }, tickets: { none: { type: 'NEW_ORDER_UNASSIGNED' } } },
    select: { id: true, projectId: true, createdAt: true },
  });
  for (const o of fresh) if (await open({ projectId: o.projectId, orderId: o.id, type: 'NEW_ORDER_UNASSIGNED', openedAt: o.createdAt }, now)) opened += 1;

  // ── No daily log: In progress, 24 h after the later of the last log and the move to In progress ──
  const logH = firstHours(hours, 'NO_DAILY_LOG');
  const working = await prisma.order.findMany({
    where: { ...inProjects, opsStage: 'IN_PROGRESS', tickets: { none: { type: 'NO_DAILY_LOG', status: 'OPEN' } } },
    select: { id: true, projectId: true, lastLogAt: true, assignedAt: true, createdAt: true },
  });
  if (working.length) {
    const moved = await prisma.workEvent.groupBy({
      by: ['orderId'],
      where: { orderId: { in: working.map((o) => o.id) }, type: 'STAGE_CHANGED', meta: { path: ['to'], equals: 'IN_PROGRESS' } },
      _max: { createdAt: true },
    });
    const movedAt = new Map(moved.map((m) => [m.orderId, m._max.createdAt]));
    for (const o of working) {
      const base = later(since, o.lastLogAt, movedAt.get(o.id), o.lastLogAt || movedAt.get(o.id) ? null : (o.assignedAt ?? o.createdAt));
      const at = new Date(base.getTime() + logH * HOUR);
      if (at > now) continue;
      // This cycle already had its ticket (closed since): wait for the next log.
      if (await prisma.ticket.count({ where: { orderId: o.id, type: 'NO_DAILY_LOG', openedAt: { gte: at } } })) continue;
      if (await open({ projectId: o.projectId, orderId: o.id, type: 'NO_DAILY_LOG', openedAt: at }, now)) opened += 1;
    }
  }

  // ── Client update due: the project's current order is open; 2 days after the last client update ──
  // T-337: none are opened while FEATURE_CLIENT_UPDATES is off.
  if (!features.clientUpdates) return { opened, closed };
  const updH = firstHours(hours, 'CLIENT_UPDATE_DUE');
  const current = await prisma.order.findMany({
    where: { ...inProjects, opsStage: { notIn: ['DELIVERED', 'DONE'] }, currentFor: { some: { profileId: { not: null } } }, tickets: { none: { type: 'CLIENT_UPDATE_DUE', status: 'OPEN' } } },
    select: { id: true, projectId: true, createdAt: true },
  });
  if (current.length) {
    const last = await prisma.workItem.groupBy({
      by: ['projectId'],
      where: { projectId: { in: current.map((o) => o.projectId) }, fromSide: 'SALES', kind: { in: [...CLIENT_UPDATE_KINDS] }, cancelledAt: null },
      _max: { createdAt: true },
    });
    const lastAt = new Map(last.map((l) => [l.projectId, l._max.createdAt]));
    // T-310: the last "Mark client updated" restarts the timer like a Client message does.
    const marked = await prisma.workEvent.groupBy({
      by: ['projectId'],
      where: { projectId: { in: current.map((o) => o.projectId) }, type: 'CLIENT_UPDATED' },
      _max: { createdAt: true },
    });
    const markedAt = new Map(marked.map((m) => [m.projectId, m._max.createdAt]));
    for (const o of current) {
      const at = new Date(later(since, o.createdAt, lastAt.get(o.projectId), markedAt.get(o.projectId)).getTime() + updH * HOUR);
      if (at > now) continue;
      if (await prisma.ticket.count({ where: { orderId: o.id, type: 'CLIENT_UPDATE_DUE', openedAt: { gte: at } } })) continue;
      if (await open({ projectId: o.projectId, orderId: o.id, type: 'CLIENT_UPDATE_DUE', openedAt: at }, now)) opened += 1;
    }
  }
  return { opened, closed };
};
