import { EDIT_WINDOW_MS } from './work.constant';

// ADR 0079 (amends T-326): who may edit or delete a thread message.
//
//   Edit    its author, for 24 hours after sending; a Daily log for 15 minutes (it moves the order's progress).
//           Not Client wants update (no text) and not a cancelled message.
//   Delete  its author: while it is New as before, and otherwise for 24 hours after sending. Never a Daily log
//           (edit it instead), a Meeting (cancel the meeting), the Portal Bot's Request delivery, or a Draft or
//           Delivery waiting in QC. Deleting closes the tickets the message opened.

export const MESSAGE_EDIT_WINDOW_MS = 24 * 60 * 60 * 1000;
export const NO_EDIT_KINDS: readonly string[] = ['CLIENT_WANTS_UPDATE', 'REQUEST_DELIVERY'];
export const NO_DELETE_KINDS: readonly string[] = ['DAILY_LOG', 'MEETING', 'REQUEST_DELIVERY'];

type RuleItem = { kind: string; status: string | null; createdAt: Date; cancelledAt: Date | null; qcState: string | null; createdBy: { id: string } };

export const windowOf = (kind: string) => (kind === 'DAILY_LOG' ? EDIT_WINDOW_MS : MESSAGE_EDIT_WINDOW_MS);
export const editUntilOf = (i: { kind: string; createdAt: Date }) => new Date(i.createdAt.getTime() + windowOf(i.kind));
export const inQc = (qcState: string | null) => qcState !== null && qcState !== 'PASSED';

export const canEditItem = (actorId: string, i: RuleItem, now: number = Date.now()): boolean =>
  i.createdBy.id === actorId && !i.cancelledAt && !NO_EDIT_KINDS.includes(i.kind) && now - i.createdAt.getTime() <= windowOf(i.kind);

export const canDeleteItem = (actorId: string, i: RuleItem, now: number = Date.now()): boolean =>
  i.createdBy.id === actorId &&
  !i.cancelledAt &&
  !NO_DELETE_KINDS.includes(i.kind) &&
  !inQc(i.qcState) &&
  (i.status === 'NEW' || now - i.createdAt.getTime() <= MESSAGE_EDIT_WINDOW_MS);
