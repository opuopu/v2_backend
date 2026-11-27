import type { Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import type { CreateViewInput, UpdateViewInput } from './savedView.validation';

const NOT_FOUND = 'View not found';
const MAX_VIEWS_PER_PAGE = 50;

const select = { id: true, page: true, name: true, definition: true, createdAt: true, updatedAt: true } as const;

// A view belongs to one person. Someone else's view looks the same as one that does not exist.
const owned = async (ownerId: string, id: string) => {
  const row = await prisma.savedView.findUnique({ where: { id }, select: { id: true, ownerId: true, page: true } });
  if (!row || row.ownerId !== ownerId) throw new AppError(404, NOT_FOUND);
  return row;
};

export const listViews = (ownerId: string, page: string) =>
  prisma.savedView.findMany({ where: { ownerId, page }, select, orderBy: { name: 'asc' } });

export const createView = async (ownerId: string, input: CreateViewInput) => {
  const count = await prisma.savedView.count({ where: { ownerId, page: input.page } });
  if (count >= MAX_VIEWS_PER_PAGE) throw new AppError(400, `You can keep up to ${MAX_VIEWS_PER_PAGE} views here`);
  const same = await prisma.savedView.findUnique({
    where: { ownerId_page_name: { ownerId, page: input.page, name: input.name } },
    select: { id: true },
  });
  if (same) throw new AppError(409, 'You already have a view with this name');
  return prisma.savedView.create({
    data: { ownerId, page: input.page, name: input.name, definition: input.definition as Prisma.InputJsonValue },
    select,
  });
};

export const updateView = async (ownerId: string, id: string, input: UpdateViewInput) => {
  const view = await owned(ownerId, id);
  if (input.name) {
    const same = await prisma.savedView.findUnique({
      where: { ownerId_page_name: { ownerId, page: view.page, name: input.name } },
      select: { id: true },
    });
    if (same && same.id !== id) throw new AppError(409, 'You already have a view with this name');
  }
  return prisma.savedView.update({
    where: { id },
    data: {
      ...(input.name ? { name: input.name } : {}),
      ...(input.definition ? { definition: input.definition as Prisma.InputJsonValue } : {}),
    },
    select,
  });
};

export const deleteView = async (ownerId: string, id: string): Promise<void> => {
  await owned(ownerId, id);
  await prisma.savedView.delete({ where: { id } });
};
