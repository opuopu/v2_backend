import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import type { Actor } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { TICKET_NAME } from './ticket.constant';

// T-291 / ADR 0060 §6.2: the ticket table. Each step's hours live in app_settings (`sla.*`) and are read on every
// run, so a change made by the Super Admin applies to open tickets from the next minute. The fallbacks are the spec's
// starting values (the seed writes the same numbers), used only when a key is missing or broken.

export type StepName = 'REMINDER' | 'ESCALATION_1' | 'ESCALATION_2';
/** Who a step goes to. OWNER is worked out by ticket.owner.ts at that moment. */
export type StepTarget = 'OWNER' | 'SALES_LEAD' | 'OPS_LEAD' | 'OPS_LEAD_BACKUP' | 'OPS_MANAGER';
export type StepDef = { step: StepName; key: string; fallback: number; to: StepTarget[] };

const s = (step: StepName, key: string, fallback: number, ...to: StepTarget[]): StepDef => ({ step, key, fallback, to });

/** The spec's ticket table (Part 5) and C5 (Client wants update uses the Client issue hours and people). */
export const TICKET_STEPS: Record<string, StepDef[]> = {
  REQUEST_INFO: [s('REMINDER', 'sla.requestInfo.reminderHours', 3, 'OWNER'), s('ESCALATION_1', 'sla.requestInfo.escalation1Hours', 12, 'SALES_LEAD')],
  CLIENT_ISSUE: [
    s('REMINDER', 'sla.clientIssue.reminderHours', 4, 'OWNER'),
    s('ESCALATION_1', 'sla.clientIssue.escalation1Hours', 8, 'OPS_LEAD'),
    s('ESCALATION_2', 'sla.clientIssue.escalation2Hours', 24, 'OPS_MANAGER'),
  ],
  REQUEST_DELIVERY: [s('REMINDER', 'sla.requestDelivery.reminderHours', 1, 'OWNER'), s('ESCALATION_1', 'sla.requestDelivery.escalation1Hours', 4, 'SALES_LEAD')],
  CLIENT_WANTS_UPDATE: [
    s('REMINDER', 'sla.clientWantsUpdate.reminderHours', 4, 'OWNER'),
    s('ESCALATION_1', 'sla.clientWantsUpdate.escalation1Hours', 8, 'OPS_LEAD'),
    s('ESCALATION_2', 'sla.clientWantsUpdate.escalation2Hours', 24, 'OPS_MANAGER'),
  ],
  // System tickets (opened by T-296 / T-298). The Lead's backup is the Ops Lead until T-297 extends opsLeadsOf.
  NEW_ORDER_UNASSIGNED: [s('ESCALATION_1', 'sla.newOrderUnassigned.escalation1Hours', 3, 'OPS_LEAD_BACKUP', 'OPS_MANAGER')],
  QC_WAITING: [s('ESCALATION_1', 'sla.qcWaiting.escalation1Hours', 8, 'OPS_LEAD_BACKUP')],
  NO_DAILY_LOG: [s('REMINDER', 'sla.noDailyLog.reminderHours', 24, 'OWNER'), s('ESCALATION_1', 'sla.noDailyLog.escalation1Hours', 48, 'OPS_LEAD')],
  CLIENT_UPDATE_DUE: [s('REMINDER', 'sla.clientUpdateDue.reminderHours', 48, 'OWNER'), s('ESCALATION_1', 'sla.clientUpdateDue.escalation1Hours', 72, 'SALES_LEAD')],
};

/** The system opens these two at their reminder time (v4 data model), so their hours count from that much earlier. */
export const OPENED_AT_REMINDER = new Set(['NO_DAILY_LOG', 'CLIENT_UPDATE_DUE']);

export const ROLE_LABEL: Record<Exclude<StepTarget, 'OWNER'>, string> = {
  SALES_LEAD: 'Sales Lead',
  OPS_LEAD: 'Ops Lead',
  OPS_LEAD_BACKUP: "Lead's backup",
  OPS_MANAGER: 'Operation Manager',
};

export const MIN_HOURS = 1;
export const MAX_HOURS = 720;
export const SLA_KEYS: string[] = Object.values(TICKET_STEPS).flatMap((steps) => steps.map((x) => x.key));
const FALLBACK = new Map(Object.values(TICKET_STEPS).flatMap((steps) => steps.map((x) => [x.key, x.fallback] as const)));

const valid = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= MIN_HOURS && v <= MAX_HOURS;

/** Every `sla.*` hour now, by key. One query. */
export const readHours = async (db: Pick<Prisma.TransactionClient, 'appSetting'> = prisma): Promise<Map<string, number>> => {
  const rows = await db.appSetting.findMany({ where: { key: { in: SLA_KEYS } }, select: { key: true, value: true } });
  const stored = new Map(rows.map((r) => [r.key, r.value as unknown]));
  return new Map(SLA_KEYS.map((k) => [k, valid(stored.get(k)) ? (stored.get(k) as number) : FALLBACK.get(k)!]));
};

// ───────────────────────── Ticket hours API ─────────────────────────

export const HOURS_FORBIDDEN = 'You cannot do this. Ask your Lead.';
export const BAD_HOURS = `Use a whole number of hours from ${MIN_HOURS} to ${MAX_HOURS}.`;
export const HOURS_ORDER = 'Each escalation must come after the step before it.';

export const updateHoursBodySchema = z
  .object({
    hours: z
      .record(z.string(), z.number().int().min(MIN_HOURS).max(MAX_HOURS))
      .refine((r) => Object.keys(r).length > 0 && Object.keys(r).every((k) => SLA_KEYS.includes(k))),
  })
  .strict();
export type UpdateHoursInput = z.infer<typeof updateHoursBodySchema>;

/** Leads and above: Super Admin, or a Head or Manager anywhere. */
const mayRead = (a: Actor) => a.systemRole === 'SUPER_ADMIN' || a.memberships.some((m) => m.position === 'HEAD' || m.position === 'MANAGER');

const table = (hours: Map<string, number>) => ({
  tickets: Object.entries(TICKET_STEPS).map(([type, steps]) => ({
    type,
    name: TICKET_NAME[type],
    steps: steps.map((x) => ({ step: x.step, key: x.key, hours: hours.get(x.key)!, to: x.to.map((t) => (t === 'OWNER' ? 'Owner' : ROLE_LABEL[t])) })),
  })),
  hours: Object.fromEntries(hours),
});

export const getTicketHours = async (actor: Actor) => {
  if (!mayRead(actor)) throw new AppError(403, HOURS_FORBIDDEN);
  return table(await readHours());
};

export const requireHoursEditor = (actor: Actor): void => {
  if (actor.systemRole !== 'SUPER_ADMIN') throw new AppError(403, HOURS_FORBIDDEN);
};

/** Super Admin only. Each changed key writes an APP_SETTING audit row. */
export const updateTicketHours = async (actor: Actor, input: UpdateHoursInput) => {
  requireHoursEditor(actor);
  return prisma.$transaction(async (tx) => {
    const before = await readHours(tx);
    const after = new Map(before);
    for (const [k, v] of Object.entries(input.hours)) after.set(k, v);
    for (const steps of Object.values(TICKET_STEPS)) {
      for (let i = 1; i < steps.length; i += 1) if (after.get(steps[i].key)! <= after.get(steps[i - 1].key)!) throw new AppError(400, HOURS_ORDER);
    }
    for (const [key, value] of Object.entries(input.hours)) {
      await tx.appSetting.upsert({ where: { key }, create: { key, value, updatedById: actor.id }, update: { value, updatedById: actor.id } });
      if (before.get(key) !== value) {
        await writeAudit(tx, { entity: 'APP_SETTING', entityId: key, action: 'UPDATE', actorId: actor.id, changes: { value: [before.get(key) ?? null, value] } });
      }
    }
    return table(after);
  });
};
