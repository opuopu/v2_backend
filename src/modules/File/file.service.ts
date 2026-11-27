import { randomUUID } from 'crypto';
import AppError from '../../errors/AppError';
import type { Actor } from '../../authz/types';
import { presignDownload, presignUpload, UPLOAD_URL_TTL_SECONDS } from '../../lib/storage';
import { FILE_PURPOSES, type FilePurpose } from './file.constant';
import type { UploadUrlBody } from './file.validation';

const FORBIDDEN = 'You are not allowed to do this';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type FileKey = { purpose: FilePurpose; uploaderId: string };
export type DownloadCheck = (actor: Actor, file: FileKey & { key: string }) => boolean | Promise<boolean>;

/** The key is `<purpose>/<uploaderId>/<uuid>-<name>`, so it says whose file it is and what for. */
export const buildKey = (purpose: FilePurpose, uploaderId: string, fileName: string): string => {
  const safe = fileName.replace(/[^A-Za-z0-9._-]/g, '_').replace(/\.{2,}/g, '.').replace(/^\.+/, '').slice(-80) || 'file';
  return `${purpose}/${uploaderId}/${randomUUID()}-${safe}`;
};

export const parseKey = (key: string): FileKey | null => {
  const parts = key.split('/');
  if (parts.length !== 3 || parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  const [purpose, uploaderId] = parts;
  if (!(purpose in FILE_PURPOSES) || !UUID.test(uploaderId)) return null;
  return { purpose: purpose as FilePurpose, uploaderId };
};

// Per-purpose read rules. A module registers its own when its files can be shared (a complaint's
// documents, a chat group's attachments). Until then only the uploader and a Super Admin can open
// a file, which is the safe default.
const checks = new Map<FilePurpose, DownloadCheck>();
export const registerDownloadCheck = (purpose: FilePurpose, check: DownloadCheck): void => {
  checks.set(purpose, check);
};
export const clearDownloadChecks = (): void => checks.clear();

const defaultCheck: DownloadCheck = (actor, file) =>
  actor.id === file.uploaderId || actor.systemRole === 'SUPER_ADMIN';

export const createUploadUrl = async (actor: Actor, body: UploadUrlBody) => {
  const allowed: readonly string[] = FILE_PURPOSES[body.purpose];
  if (!allowed.includes(body.contentType)) throw new AppError(400, 'This file type is not allowed');
  const key = buildKey(body.purpose, actor.id, body.fileName);
  const url = await presignUpload(key, body.contentType, body.size);
  return { url, key, method: 'PUT', headers: { 'Content-Type': body.contentType }, expiresIn: UPLOAD_URL_TTL_SECONDS };
};

export const createDownloadUrl = async (actor: Actor, key: string) => {
  const file = parseKey(key);
  if (!file) throw new AppError(404, 'File not found');
  const allowed = await (checks.get(file.purpose) ?? defaultCheck)(actor, { ...file, key });
  if (!allowed) throw new AppError(403, FORBIDDEN);
  return { url: await presignDownload(key) };
};
