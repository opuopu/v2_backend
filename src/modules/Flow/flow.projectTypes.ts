import type { Request } from 'express';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client';
import { isSuperAdmin } from '../../authz/rules';
import type { Actor } from '../../authz/types';
import AppError from '../../errors/AppError';
import { writeAudit } from '../../lib/audit';
import { prisma } from '../../lib/prisma';
import { stripTags } from '../../lib/sanitize';
import catchAsync from '../../utils/catchAsync';
import sendResponse from '../../utils/sendResponse';

// ADR 0102: project types. A type gives an order the files a Delivery needs; its stored tasks are no longer
// suggested (ADR 0108). An order's
// type is the one chosen for it, else the type whose match words fit the project's category text, else the common one.
// Anyone signed in reads the list; only a Super Admin changes it, and every change is in the audit log.

type Db = Pick<Prisma.TransactionClient, 'projectType'>;

export const TYPE_NOT_FOUND = 'Project type not found';
export const ONLY_SUPER_ADMIN = 'Only a Super Admin can change this.';
export const NAME_TAKEN = 'A project type with this name already exists.';
export const COMMON_STAYS = 'The common list cannot be switched off.';

export const MAX_TASKS = 50;
const MAX_WORDS = 30;
const MAX_FILES = 10;

const typeSelect = { id: true, name: true, matchWords: true, tasks: true, requiredFiles: true, isCommon: true, isActive: true } as const;
type TypeRow = Prisma.ProjectTypeGetPayload<{ select: typeof typeSelect }>;
export type TypeTask = { part: string; task: string };
export type ProjectTypeView = { id: string; name: string; matchWords: string[]; tasks: TypeTask[]; requiredFiles: string[]; isCommon: boolean };

/** The stored task list, read defensively: anything that is not { part, task } text is dropped. */
const tasksOf = (raw: unknown): TypeTask[] =>
  Array.isArray(raw)
    ? raw.flatMap((t) => {
        const r = t as { part?: unknown; task?: unknown } | null;
        return r && typeof r.part === 'string' && typeof r.task === 'string' && r.task.trim() ? [{ part: r.part, task: r.task }] : [];
      })
    : [];

export const projectTypeView = (r: TypeRow): ProjectTypeView => ({ id: r.id, name: r.name, matchWords: r.matchWords, tasks: tasksOf(r.tasks), requiredFiles: r.requiredFiles, isCommon: r.isCommon });

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Whole-word match: "dm" fits "DM service" and never "admin". */
const hasWord = (text: string, word: string): boolean => new RegExp(`(?<![a-z0-9])${escapeRe(word).replace(/\s+/g, '\\s+')}(?![a-z0-9])`, 'i').test(text);

/** The type a category text means: the longest match word wins; null when none fits. Pure. */
export const matchProjectType = <T extends { matchWords: string[]; isCommon: boolean }>(types: T[], category: string | null | undefined): T | null => {
  const text = (category ?? '').toLowerCase().trim();
  if (!text) return null;
  let best: { type: T; size: number } | null = null;
  for (const type of types) {
    if (type.isCommon) continue;
    for (const raw of type.matchWords) {
      const word = raw.toLowerCase().trim();
      if (word && hasWord(text, word) && (!best || word.length > best.size)) best = { type, size: word.length };
    }
  }
  return best?.type ?? null;
};

export type TypedOrder = { projectTypeId: string | null; project: { category: string | null } };

/** The same choice as projectTypeFor, over a list already loaded (for lists of orders). */
export const pickProjectType = (types: ProjectTypeView[], order: TypedOrder): ProjectTypeView | null =>
  (order.projectTypeId ? types.find((t) => t.id === order.projectTypeId) : null) ?? matchProjectType(types, order.project.category) ?? types.find((t) => t.isCommon) ?? null;

/** Every type that is switched on, the common one last. */
export const activeProjectTypes = async (db: Db = prisma): Promise<ProjectTypeView[]> =>
  (await db.projectType.findMany({ where: { isActive: true }, orderBy: [{ isCommon: 'asc' }, { name: 'asc' }], select: typeSelect })).map(projectTypeView);

/**
 * The order's project type: the one chosen for it (while it is switched on), else a match on the project's category
 * text, else the common list. Null only when no common list exists.
 */
export const projectTypeFor = async (order: TypedOrder, db: Db = prisma): Promise<ProjectTypeView | null> => pickProjectType(await activeProjectTypes(db), order);

// ───────────────────────── Super Admin changes ─────────────────────────

const text = (max: number) => z.string().transform((s) => stripTags(s).replace(/\s+/g, ' ').trim()).pipe(z.string().min(1, 'This cannot be empty').max(max));
const unique = (list: string[]) => [...new Map(list.map((s) => [s.toLowerCase(), s])).values()];

const fields = {
  name: text(60),
  matchWords: z.array(text(60)).max(MAX_WORDS).transform((l) => unique(l.map((w) => w.toLowerCase()))),
  tasks: z.array(z.object({ part: text(80), task: text(10_000) }).strict()).max(MAX_TASKS, `A list can have ${MAX_TASKS} tasks at most`),
  requiredFiles: z.array(text(60)).max(MAX_FILES).transform(unique),
};
export const projectTypeCreateSchema = z.object({ name: fields.name, matchWords: fields.matchWords.default([]), tasks: fields.tasks.default([]), requiredFiles: fields.requiredFiles.default([]) }).strict();
export const projectTypeUpdateSchema = z.object(fields).partial().strict();
export type ProjectTypeCreate = z.infer<typeof projectTypeCreateSchema>;
export type ProjectTypeUpdate = z.infer<typeof projectTypeUpdateSchema>;

const requireAdmin = (actor: Actor) => {
  if (!isSuperAdmin(actor)) throw new AppError(403, ONLY_SUPER_ADMIN);
};
const nameFree = async (tx: Db, name: string, exceptId?: string) => {
  const other = await tx.projectType.findFirst({ where: { name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) }, select: { id: true } });
  if (other) throw new AppError(409, NAME_TAKEN);
};
// The audit log has no entity for a project type, so it is filed as a setting, marked in meta.
const audit = (tx: Prisma.TransactionClient, id: string, action: 'CREATE' | 'UPDATE' | 'DELETE', actorId: string, name: string, changes?: Prisma.InputJsonValue) =>
  writeAudit(tx, { entity: 'APP_SETTING', entityId: id, action, actorId, ...(changes ? { changes } : {}), meta: { kind: 'PROJECT_TYPE', name } });

export const listProjectTypes = (): Promise<ProjectTypeView[]> => activeProjectTypes();

export const createProjectType = async (actor: Actor, body: ProjectTypeCreate): Promise<ProjectTypeView> => {
  requireAdmin(actor);
  return prisma.$transaction(async (tx) => {
    const data = { name: body.name, matchWords: body.matchWords, tasks: body.tasks, requiredFiles: body.requiredFiles };
    // A name that was switched off earlier comes back with the new lists (names are unique in the table).
    const same = await tx.projectType.findFirst({ where: { name: { equals: body.name, mode: 'insensitive' } }, select: { id: true, isActive: true } });
    if (same?.isActive) throw new AppError(409, NAME_TAKEN);
    const row = same ? await tx.projectType.update({ where: { id: same.id }, data: { ...data, isActive: true }, select: typeSelect }) : await tx.projectType.create({ data, select: typeSelect });
    await audit(tx, row.id, 'CREATE', actor.id, row.name, { name: [null, row.name] });
    return projectTypeView(row);
  });
};

export const updateProjectType = async (actor: Actor, id: string, body: ProjectTypeUpdate): Promise<ProjectTypeView> => {
  requireAdmin(actor);
  return prisma.$transaction(async (tx) => {
    const before = await tx.projectType.findUnique({ where: { id }, select: typeSelect });
    if (!before || !before.isActive) throw new AppError(404, TYPE_NOT_FOUND);
    if (body.name !== undefined && body.name.toLowerCase() !== before.name.toLowerCase()) await nameFree(tx, body.name, id);
    const row = await tx.projectType.update({ where: { id }, data: body, select: typeSelect });
    const old = projectTypeView(before);
    const now = projectTypeView(row);
    const changes: Record<string, [unknown, unknown]> = {};
    for (const k of ['name', 'matchWords', 'tasks', 'requiredFiles'] as const) if (JSON.stringify(old[k]) !== JSON.stringify(now[k])) changes[k] = [old[k], now[k]];
    if (Object.keys(changes).length) await audit(tx, id, 'UPDATE', actor.id, row.name, changes as Prisma.InputJsonValue);
    return now;
  });
};

/** Switches the type off: it leaves the list, and orders that had it fall back to a match or the common list. */
export const switchOffProjectType = async (actor: Actor, id: string): Promise<{ id: string }> => {
  requireAdmin(actor);
  await prisma.$transaction(async (tx) => {
    const before = await tx.projectType.findUnique({ where: { id }, select: typeSelect });
    if (!before || !before.isActive) throw new AppError(404, TYPE_NOT_FOUND);
    if (before.isCommon) throw new AppError(409, COMMON_STAYS);
    await tx.projectType.update({ where: { id }, data: { isActive: false } });
    await audit(tx, id, 'DELETE', actor.id, before.name, { isActive: [true, false] });
  });
  return { id };
};

// ───────────────────────── Route handlers ─────────────────────────

const actorOf = (req: Request): Actor => {
  if (!req.actor) throw new AppError(401, 'You are not logged in');
  return req.actor;
};
const idOf = (raw: unknown): string => {
  const id = z.string().uuid().safeParse(raw);
  if (!id.success) throw new AppError(404, TYPE_NOT_FOUND);
  return id.data;
};

/** GET /flow/project-types */
export const listProjectTypesHandler = catchAsync(async (req: Request, res) => {
  actorOf(req);
  sendResponse(res, { statusCode: 200, success: true, message: 'Project types', data: await listProjectTypes() });
});

/** POST /flow/project-types */
export const createProjectTypeHandler = catchAsync(async (req: Request, res) => {
  const data = await createProjectType(actorOf(req), projectTypeCreateSchema.parse(req.body ?? {}));
  sendResponse(res, { statusCode: 201, success: true, message: 'Project type added', data });
});

/** PATCH /flow/project-types/:id */
export const updateProjectTypeHandler = catchAsync(async (req: Request, res) => {
  const data = await updateProjectType(actorOf(req), idOf(req.params.id), projectTypeUpdateSchema.parse(req.body ?? {}));
  sendResponse(res, { statusCode: 200, success: true, message: 'Project type saved', data });
});

/** DELETE /flow/project-types/:id */
export const switchOffProjectTypeHandler = catchAsync(async (req: Request, res) => {
  const data = await switchOffProjectType(actorOf(req), idOf(req.params.id));
  sendResponse(res, { statusCode: 200, success: true, message: 'Project type switched off', data });
});
