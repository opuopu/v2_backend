import AppError from '../../errors/AppError';
import { canPostAnnouncement, canReadAnnouncements } from '../../authz/rules';
import type { Actor } from '../../authz/types';
import { prisma } from '../../lib/prisma';
import { safeUserSelect, toSafeUser } from '../../lib/safeUser';
import { sanitizeRichText, stripTags } from '../../lib/sanitize';
import { buildMeta, getPagination, type PaginationInput } from '../../utils/pagination';
import type { CreateAnnouncementInput, UpdateAnnouncementInput } from './announcement.validation';

const FORBIDDEN = 'You are not allowed to do this';

const select = {
  id: true,
  title: true,
  body: true,
  createdAt: true,
  updatedAt: true,
  createdBy: { select: safeUserSelect },
} as const;

type Row = {
  id: string;
  title: string;
  body: string;
  createdAt: Date;
  updatedAt: Date;
  createdBy: Parameters<typeof toSafeUser>[0];
};

const view = (r: Row) => ({
  id: r.id,
  title: r.title,
  body: r.body,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
  author: toSafeUser(r.createdBy),
});

const requireReader = (actor: Actor): void => {
  if (!canReadAnnouncements(actor)) throw new AppError(403, FORBIDDEN);
};
const requirePoster = (actor: Actor): void => {
  if (!canPostAnnouncement(actor)) throw new AppError(403, FORBIDDEN);
};

export const listAnnouncements = async (actor: Actor, input: PaginationInput) => {
  requireReader(actor);
  const { page, limit, skip, take } = getPagination(input);
  const [rows, total] = await Promise.all([
    prisma.announcement.findMany({ select, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip, take }),
    prisma.announcement.count(),
  ]);
  return { data: rows.map(view), meta: buildMeta(page, limit, total) };
};

export const getAnnouncement = async (actor: Actor, id: string) => {
  requireReader(actor);
  const row = await prisma.announcement.findUnique({ where: { id }, select });
  if (!row) throw new AppError(404, 'Announcement not found');
  return view(row);
};

export const createAnnouncement = async (actor: Actor, input: CreateAnnouncementInput) => {
  requirePoster(actor);
  const title = stripTags(input.title);
  const body = sanitizeRichText(input.body);
  if (!title || !body) throw new AppError(400, 'Title and body cannot be empty');
  const row = await prisma.announcement.create({ data: { title, body, createdById: actor.id }, select });
  return view(row);
};

export const updateAnnouncement = async (actor: Actor, id: string, input: UpdateAnnouncementInput) => {
  requirePoster(actor);
  const data: { title?: string; body?: string } = {};
  if (input.title !== undefined) data.title = stripTags(input.title);
  if (input.body !== undefined) data.body = sanitizeRichText(input.body);
  if (data.title === '' || data.body === '') throw new AppError(400, 'Title and body cannot be empty');
  const found = await prisma.announcement.findUnique({ where: { id }, select: { id: true } });
  if (!found) throw new AppError(404, 'Announcement not found');
  const row = await prisma.announcement.update({ where: { id }, data, select });
  return view(row);
};

export const deleteAnnouncement = async (actor: Actor, id: string): Promise<void> => {
  requirePoster(actor);
  const found = await prisma.announcement.findUnique({ where: { id }, select: { id: true } });
  if (!found) throw new AppError(404, 'Announcement not found');
  await prisma.announcement.delete({ where: { id } });
};
