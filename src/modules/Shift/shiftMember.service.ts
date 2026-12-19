import AppError from '../../errors/AppError';
import type { Actor } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { queueHandoverNote } from '../Ai/features/handoverNote';
import { takeOver } from './shiftHold.service';
import {
  ALREADY_ON_SHIFT,
  activeShift,
  addProfile,
  checkRequested,
  hidesNames,
  isUniqueConflict,
  myShift,
  openHolds,
  openSession,
  plannedEndFor,
  requireHolder,
} from './shiftSession.service';

// T-331 / ADR 0069 §4: the Start your shift card of a Sales member. One step opens the shift and takes the chosen
// profiles; every take keeps the rules of ADR 0060 §5 and ADR 0064, and a refused one is reported, not fatal.

export const TAKE_FAILED = 'Could not take this profile. Try again.';

type Taken = { profileId: string; name: string };
type Failed = { profileId: string; name: string | null; message: string };

/**
 * POST /shifts/session/start-with-profiles: opens the shift, then takes each chosen profile in turn (a free one is
 * taken, a held one is taken over, ADR 0064). A refused take is reported and the shift stays open.
 */
export const startWithProfiles = async (actor: Actor, input: { shiftId: string; profileIds: string[] }) => {
  const teams = await requireHolder(actor);
  const shift = await activeShift(input.shiftId);
  if (await openSession(actor.id)) throw new AppError(409, ALREADY_ON_SHIFT);
  const ids = [...new Set(input.profileIds)];
  const now = new Date();
  await prisma
    .$transaction(async (tx) => {
      const session = await tx.shiftSession.create({
        data: { userId: actor.id, shiftId: shift.id, startedAt: now, plannedEndAt: plannedEndFor(shift.endTime, now) },
        select: { id: true },
      });
      await writeAudit(tx, {
        entity: 'SHIFT_SESSION',
        entityId: session.id,
        action: 'SHIFT_START',
        actorId: actor.id,
        meta: { shiftId: shift.id, profileIds: ids, via: 'START_WITH_PROFILES' },
      });
    })
    .catch((err) => Promise.reject(isUniqueConflict(err) ? new AppError(409, ALREADY_ON_SHIFT) : err));

  const taken: Taken[] = [];
  const failed: Failed[] = [];
  for (const id of ids) {
    try {
      const [p] = await checkRequested(prisma, actor, teams, [id]);
      const held = (await openHolds(prisma, [id]))[0];
      if (held) await takeOver(actor, id, null, { quiet: true });
      else await addProfile(actor, id);
      taken.push({ profileId: id, name: p.name });
    } catch (err) {
      // Only a profile of a team the caller leads is named (ADR 0102 §8); any other stays unnamed.
      const own = await prisma.profile.findFirst({ where: { id, salesTeamId: { in: teams } }, select: { name: true, salesTeamId: true } });
      failed.push({ profileId: id, name: own && !(await hidesNames(actor, own.salesTeamId)) ? own.name : null, message: err instanceof AppError ? err.message : TAKE_FAILED });
    }
  }
  const handoverNote = await queueHandoverNote(actor, taken.map((t) => t.profileId));
  const session = await myShift(actor);
  return session && { ...session, handoverNote: handoverNote ?? session.handoverNote, taken, failed };
};
