import AppError from '../../errors/AppError';
import { canEditDesignations } from '../../authz/rules';
import type { Actor } from '../../authz/types';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import type {
  CreateDesignationInput,
  ReorderDesignationsInput,
  UpdateDesignationInput,
} from './designation.validation';

const FORBIDDEN = 'You are not allowed to do this';
const NAME_TAKEN = 'A designation with this name already exists';

const select = { id: true, name: true, isActive: true, sortOrder: true } as const;
const order = [{ sortOrder: 'asc' }, { name: 'asc' }] as const;

export type DesignationView = { id: string; name: string; isActive: boolean; sortOrder: number };

const requireEditor = (actor: Actor): void => {
  if (!canEditDesignations(actor)) throw new AppError(403, FORBIDDEN);
};

const nameTaken = async (name: string, exceptId?: string): Promise<boolean> => {
  const found = await prisma.designation.findFirst({
    where: { name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { NOT: { id: exceptId } } : {}) },
    select: { id: true },
  });
  return found !== null;
};

/** The dropdown list. Inactive entries are only returned to a Super Admin who asks for them. */
export const listDesignations = async (actor: Actor, includeInactive: boolean): Promise<DesignationView[]> => {
  const all = includeInactive && canEditDesignations(actor);
  return prisma.designation.findMany({
    where: all ? {} : { isActive: true },
    select,
    orderBy: [...order],
  });
};

export const createDesignation = async (actor: Actor, input: CreateDesignationInput): Promise<DesignationView> => {
  requireEditor(actor);
  if (await nameTaken(input.name)) throw new AppError(409, NAME_TAKEN);
  return prisma.$transaction(async (tx) => {
    const last = await tx.designation.findFirst({ orderBy: { sortOrder: 'desc' }, select: { sortOrder: true } });
    const created = await tx.designation.create({
      data: { name: input.name, sortOrder: (last?.sortOrder ?? -1) + 1, createdById: actor.id },
      select,
    });
    await writeAudit(tx, {
      entity: 'DESIGNATION',
      entityId: created.id,
      action: 'CREATE',
      actorId: actor.id,
      changes: { before: null, after: { ...created } },
    });
    return created;
  });
};

/** Rename, activate or deactivate. Users who hold a deactivated designation keep it. */
export const updateDesignation = async (
  actor: Actor,
  id: string,
  input: UpdateDesignationInput,
): Promise<DesignationView> => {
  requireEditor(actor);
  const before = await prisma.designation.findUnique({ where: { id }, select });
  if (!before) throw new AppError(404, 'Designation not found');
  const data: { name?: string; isActive?: boolean } = {};
  if (input.name !== undefined && input.name !== before.name) data.name = input.name;
  if (input.isActive !== undefined && input.isActive !== before.isActive) data.isActive = input.isActive;
  if (Object.keys(data).length === 0) return before;
  if (data.name !== undefined && (await nameTaken(data.name, id))) throw new AppError(409, NAME_TAKEN);

  return prisma.$transaction(async (tx) => {
    const updated = await tx.designation.update({ where: { id }, data, select });
    await writeAudit(tx, {
      entity: 'DESIGNATION',
      entityId: id,
      action: 'UPDATE',
      actorId: actor.id,
      changes: {
        before: { name: before.name, isActive: before.isActive },
        after: { name: updated.name, isActive: updated.isActive },
      },
    });
    return updated;
  });
};

/** `ids` is the new order; listed entries come first and any others follow in their old order. */
export const reorderDesignations = async (
  actor: Actor,
  input: ReorderDesignationsInput,
): Promise<DesignationView[]> => {
  requireEditor(actor);
  if (new Set(input.ids).size !== input.ids.length) throw new AppError(400, 'Duplicate ids in the order');
  return prisma.$transaction(async (tx) => {
    const current = await tx.designation.findMany({ select, orderBy: [...order] });
    const known = new Set(current.map((d) => d.id));
    if (input.ids.some((i) => !known.has(i))) throw new AppError(404, 'Designation not found');
    const listed = new Set(input.ids);
    const next = [...input.ids, ...current.filter((d) => !listed.has(d.id)).map((d) => d.id)];
    for (let i = 0; i < next.length; i += 1) {
      const row = current.find((d) => d.id === next[i])!;
      if (row.sortOrder !== i) await tx.designation.update({ where: { id: next[i] }, data: { sortOrder: i } });
    }
    await writeAudit(tx, {
      entity: 'DESIGNATION',
      entityId: next[0],
      action: 'UPDATE',
      actorId: actor.id,
      changes: { before: { order: current.map((d) => d.id) }, after: { order: next } },
      meta: { reorder: true },
    });
    return tx.designation.findMany({ select, orderBy: [...order] });
  });
};
