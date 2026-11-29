import type { Actor } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import { checkAvatarKey } from '../File/avatar';

/** The caller's own profile photo (ADR 0028). Only the person changes it, and only to their own upload. */
export const getMyPhoto = async (actor: Actor) => {
  const row = await prisma.user.findUniqueOrThrow({ where: { id: actor.id }, select: { avatarKey: true } });
  return { avatarKey: row.avatarKey };
};

export const setMyPhoto = async (actor: Actor, key: string | null) => {
  const avatarKey = key === null ? null : await checkAvatarKey(actor, key);
  await prisma.user.update({ where: { id: actor.id }, data: { avatarKey } });
  return { avatarKey };
};
