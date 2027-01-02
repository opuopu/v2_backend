import type { Side } from './work.access';

import type { OpsStage } from '../../../generated/prisma/client';

// ADR 0033: the fixed quick-update phrases, in the brief's order. Editing them is a later task.
// T-325 / ADR 0068 §6: each phrase carries an action and the order stages where it shows (null: every stage). The
// index stays the phrase's id (POST /work/projects/:id/quick { phrase }), so the lists keep their order. DAILY_LOG is
// supported by the quick route (the phrase as the note, the order's progress as it stands) for a later phrase list.
export type QuickAction = 'MESSAGE' | 'REQUEST_INFO' | 'DAILY_LOG' | 'SUBMIT_QC';
export type QuickPhrase = { text: string; action: QuickAction; stages: readonly OpsStage[] | null };

/** Stages where the member is still building: a Daily log or Submit for QC fits. */
const WORKING: readonly OpsStage[] = ['TODO', 'IN_PROGRESS', 'QC_FAILED', 'REVISION'];
/** Stages where asking Sales for something fits (not yet delivered). */
const ASKING: readonly OpsStage[] = ['TODO', 'IN_PROGRESS', 'WAITING_ON_SALES', 'QC', 'QC_FAILED', 'DELIVERY_REQUESTED', 'REVISION'];

export const QUICK_PHRASE_ACTIONS: Record<Side, readonly QuickPhrase[]> = {
  SALES: [
    { text: 'Any update for the client?', action: 'MESSAGE', stages: null },
    { text: 'Timeline is short, need an update today', action: 'MESSAGE', stages: null },
    { text: 'Client is waiting for an update', action: 'MESSAGE', stages: null },
    { text: 'Client approved, please continue', action: 'MESSAGE', stages: null },
    { text: 'Client wants changes, details coming', action: 'MESSAGE', stages: null },
    { text: 'Client asked for an ETA', action: 'MESSAGE', stages: null },
    { text: 'Client wants a call', action: 'MESSAGE', stages: null },
    { text: 'Client is unhappy, please check', action: 'MESSAGE', stages: null },
  ],
  OPERATION: [
    { text: 'Working on it, update soon', action: 'MESSAGE', stages: null },
    { text: 'Update will be ready today', action: 'MESSAGE', stages: null },
    // ADR 0068 §6: "Done, please check and share with client" is replaced by Submit for QC.
    { text: 'Done, submitting for QC', action: 'SUBMIT_QC', stages: WORKING },
    { text: 'Need more info from the client', action: 'REQUEST_INFO', stages: ASKING },
    { text: "Waiting for the client's files or access", action: 'REQUEST_INFO', stages: ASKING },
    { text: 'Running late, new ETA coming', action: 'MESSAGE', stages: null },
    { text: 'Any feedback from the client?', action: 'MESSAGE', stages: null },
    { text: 'Please confirm with the client before we continue', action: 'REQUEST_INFO', stages: ASKING },
  ],
};

/** The phrase texts alone, by side (the old answer of GET /work/quick-phrases). */
export const QUICK_PHRASES: Record<Side, readonly string[]> = {
  SALES: QUICK_PHRASE_ACTIONS.SALES.map((p) => p.text),
  OPERATION: QUICK_PHRASE_ACTIONS.OPERATION.map((p) => p.text),
};

/**
 * Which side may send which kind. T-289 (ADR 0060 §4): Client issue and Meeting are Sales only; Daily log is Ops
 * only; Request info stays ASK_FEEDBACK; Draft and Delivery stay WORK_UPDATE + updateType (ADR 0059). QUICK_UPDATE,
 * the order line and Portal Bot lines are written by the system or their own routes, never through this list.
 */
export const KIND_SIDE = {
  WORK_UPDATE: 'OPERATION',
  ASK_FEEDBACK: 'OPERATION',
  DAILY_LOG: 'OPERATION',
  CLIENT_MESSAGE: 'SALES',
  CLIENT_WANTS_UPDATE: 'SALES',
  CLIENT_ISSUE: 'SALES',
  MEETING: 'SALES',
} as const satisfies Record<string, Side>;

export type PostKind = keyof typeof KIND_SIDE;
export const POST_KINDS = Object.keys(KIND_SIDE) as [PostKind, ...PostKind[]];
/** Requests: a real post from the other side closes them. */
export const REQUEST_KINDS: readonly PostKind[] = ['CLIENT_WANTS_UPDATE', 'ASK_FEEDBACK'];
/** T-308: one-tap kinds that keep no text or files. Request info (ASK_FEEDBACK) carries text and files again. */
export const NO_TEXT_KINDS: readonly PostKind[] = ['CLIENT_WANTS_UPDATE'];
/** T-308: Sales may send a plain work update (UPDATE) as its "Message"; Draft and Delivery stay Operation only. */
/** T-326 / ADR 0068 §5: a Meeting may be sent from either side. */
export const sendsKind = (kind: PostKind, updateType: UpdateType, side: Side): boolean =>
  KIND_SIDE[kind] === side || kind === 'MEETING' || (kind === 'WORK_UPDATE' && updateType === 'UPDATE' && side === 'SALES');
/** T-308 / ADR 0061: a Meeting's link is https:// only, at most this long; at most this many people join. */
export const MEETING_LINK_MAX = 500;
export const MEETING_JOIN_MAX = 50;
/** ADR 0104: what a BDT order takes. */
export const BDT_MESSAGES_ONLY = 'A BDT order takes only messages and deliveries';
/** Real posts: text and/or files. */
export const REAL_KINDS: readonly PostKind[] = ['WORK_UPDATE', 'CLIENT_MESSAGE'];
/** T-289: kinds that open a ticket (T-290 builds the ticket itself). */
export const TICKET_KINDS: readonly PostKind[] = ['CLIENT_ISSUE', 'ASK_FEEDBACK', 'CLIENT_WANTS_UPDATE'];
/** T-289: Daily log progress, 0 to 100 in steps of 10. */
export const PROGRESS_STEP = 10;

/** KAM status → My Work tab. Cancelled projects are in no tab. */
export const TAB_STATUSES = {
  WIP: ['WIP', 'NRA', 'REVISION', 'ISSUES'],
  MAINTENANCE: ['MAINTENANCE'],
  DELIVERED: ['DELIVERED'],
} as const;
export type Tab = keyof typeof TAB_STATUSES;

/** The My Work tab a KAM status shows under, as a label. */
export const tabOf = (status: string): string => {
  for (const [tab, list] of Object.entries(TAB_STATUSES) as [Tab, readonly string[]][]) if (list.includes(status)) return tab === 'WIP' ? 'WIP' : tab === 'MAINTENANCE' ? 'Maintenance' : 'Delivered';
  return status === 'CANCELLED' ? 'Cancelled' : status;
};

/** 2027-01-02: one word of any length is enough (was 3 characters). */
export const MIN_TEXT = 1;
export const MAX_TEXT = 10_000;
export const MAX_FILES = 10;
/** How long the person who changed a status may undo it. The screen offers Undo for five seconds. */
export const UNDO_WINDOW_MS = 30_000;
/** T-326: a Daily log can be edited by its author this long after sending. */
export const EDIT_WINDOW_MS = 15 * 60 * 1000;
/** A New item waiting longer than this is late (red). */
export const LATE_MS = 8 * 60 * 60 * 1000;

/** ADR 0059: the type of a work update. */
export const UPDATE_TYPES = ['UPDATE', 'DRAFT', 'DELIVERY'] as const;
export type UpdateType = (typeof UPDATE_TYPES)[number];
