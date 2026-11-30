import type { Side } from './work.access';

// ADR 0033: the fixed quick-update phrases, in the brief's order. Editing them is a later task.
export const QUICK_PHRASES: Record<Side, readonly string[]> = {
  SALES: [
    'Any update for the client?',
    'Timeline is short, need an update today',
    'Client is waiting for an update',
    'Client approved, please continue',
    'Client wants changes, details coming',
    'Client asked for an ETA',
    'Client wants a call',
    'Client is unhappy, please check',
  ],
  OPERATION: [
    'Working on it, update soon',
    'Update will be ready today',
    'Done, please check and share with client',
    'Need more info from the client',
    "Waiting for the client's files or access",
    'Running late, new ETA coming',
    'Any feedback from the client?',
    'Please confirm with the client before we continue',
  ],
};

/** Which side may send which kind. */
export const KIND_SIDE = {
  WORK_UPDATE: 'OPERATION',
  ASK_FEEDBACK: 'OPERATION',
  CLIENT_MESSAGE: 'SALES',
  CLIENT_WANTS_UPDATE: 'SALES',
} as const satisfies Record<string, Side>;

export type PostKind = keyof typeof KIND_SIDE;
export const POST_KINDS = Object.keys(KIND_SIDE) as [PostKind, ...PostKind[]];
/** One-tap requests: no text; a real post from the other side closes them. */
export const REQUEST_KINDS: readonly PostKind[] = ['CLIENT_WANTS_UPDATE', 'ASK_FEEDBACK'];
/** Real posts: text and/or files. */
export const REAL_KINDS: readonly PostKind[] = ['WORK_UPDATE', 'CLIENT_MESSAGE'];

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

export const MIN_TEXT = 3;
export const MAX_TEXT = 10_000;
export const MAX_FILES = 10;
/** How long the person who changed a status may undo it. The screen offers Undo for five seconds. */
export const UNDO_WINDOW_MS = 30_000;
/** A New item waiting longer than this is late (red). */
export const LATE_MS = 8 * 60 * 60 * 1000;
