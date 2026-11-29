import AppError from '../../errors/AppError';
import type { Actor } from '../../authz/types';
import { headObject } from '../../lib/storage';
import { prisma } from '../../lib/prisma';
import { AVATAR_MAX_BYTES } from './file.constant';
import { parseKey, registerDownloadCheck } from './file.service';

/** Profile and group photos: JPEG, PNG or WebP only (T-142), cropped square in the browser. */
export const AVATAR_TYPES: readonly string[] = ['image/jpeg', 'image/png', 'image/webp'];

/**
 * A photo someone wants to use: the key must be one of the caller's own AVATAR uploads, and S3
 * must really hold an image of an allowed type of at most 2 MB.
 */
export const checkAvatarKey = async (actor: Actor, key: string): Promise<string> => {
  const parsed = parseKey(key);
  if (!parsed || parsed.purpose !== 'AVATAR' || parsed.uploaderId !== actor.id) {
    throw new AppError(400, 'You can only use your own photo upload');
  }
  const stored = await headObject(key);
  if (!stored) throw new AppError(400, 'The photo was not uploaded');
  if (!stored.contentType || !AVATAR_TYPES.includes(stored.contentType)) {
    throw new AppError(400, 'A photo must be a JPEG, PNG or WebP image');
  }
  if (stored.size > AVATAR_MAX_BYTES) throw new AppError(400, 'Photos can be 2 MB at most');
  return key;
};

// Who may open a photo: the uploader; anyone logged in, for the current photo of an active
// colleague; current members, for their group's photo. A replaced photo, the photo of a blocked
// or deleted person and a group's photo for a removed member are refused.
registerDownloadCheck('AVATAR', async (actor, file) => {
  if (actor.accountStatus !== 'ACTIVE') return false;
  if (actor.id === file.uploaderId) return true;
  const person = await prisma.user.findFirst({
    where: { avatarKey: file.key, accountStatus: 'ACTIVE', deletedAt: null },
    select: { id: true },
  });
  if (person) return true;
  const group = await prisma.conversationMember.findFirst({
    where: { userId: actor.id, leftAt: null, conversation: { avatarKey: file.key } },
    select: { id: true },
  });
  return group !== null;
});
