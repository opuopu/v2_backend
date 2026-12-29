import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// ADR 0140 §1: the Direct Clients migration may only create new dc_* / wa_* types, tables and indexes and add
// constraints on those new tables. Anything that touches an existing table or enum fails here.

const MIGRATIONS = join(__dirname, '..', 'prisma', 'migrations');
const dir = readdirSync(MIGRATIONS).find((d) => d.endsWith('_direct_clients'));

const NEW = /^"?(dc|wa)_[a-z0-9_]*"?$/;

const statements = (sql: string): string[] =>
  sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

/** Null when the statement is allowed, otherwise why not. */
export const problem = (stmt: string): string | null => {
  let m = /^CREATE TYPE ("?[\w]+"?) AS ENUM \(/i.exec(stmt);
  if (m) return NEW.test(m[1]) ? null : `type ${m[1]} is not dc_/wa_`;
  m = /^CREATE TABLE ("?[\w]+"?) \(/i.exec(stmt);
  if (m) return NEW.test(m[1]) ? null : `table ${m[1]} is not dc_/wa_`;
  m = /^CREATE (?:UNIQUE )?INDEX (?:"[\w]+"|\w+) ON ("?[\w]+"?)/i.exec(stmt);
  if (m) return NEW.test(m[1]) ? null : `index on ${m[1]}`;
  m = /^ALTER TABLE ("?[\w]+"?) ADD CONSTRAINT (?:"[\w]+"|\w+) (FOREIGN KEY|PRIMARY KEY|UNIQUE|CHECK)\b/i.exec(stmt);
  if (m) return NEW.test(m[1]) ? null : `ALTER TABLE ${m[1]}`;
  return `not allowed: ${stmt.slice(0, 80)}`;
};

describe('ADR 0140 §1: the Direct Clients migration is isolated', () => {
  it('exists, with a down.sql beside it', () => {
    expect(dir).toBeTruthy();
    expect(readdirSync(join(MIGRATIONS, dir!))).toEqual(expect.arrayContaining(['migration.sql', 'down.sql']));
  });

  it('only creates dc_/wa_ objects', () => {
    const sql = readFileSync(join(MIGRATIONS, dir!, 'migration.sql'), 'utf8');
    const list = statements(sql);
    expect(list.length).toBeGreaterThan(20);
    expect(list.map(problem).filter(Boolean)).toEqual([]);
  });

  it('down.sql drops only dc_/wa_ objects', () => {
    const list = statements(readFileSync(join(MIGRATIONS, dir!, 'down.sql'), 'utf8'));
    for (const s of list) {
      const m = /^DROP (TABLE|TYPE) IF EXISTS ("?[\w]+"?)$/i.exec(s);
      expect(m && NEW.test(m[2]), s).toBeTruthy();
    }
  });

  it.each([
    'ALTER TABLE "users" ADD COLUMN "x" TEXT',
    'ALTER TYPE "SystemRole" ADD VALUE \'X\'',
    'CREATE INDEX "users_x_idx" ON "users"("x")',
    'ALTER TABLE "users" ADD CONSTRAINT "users_x_fkey" FOREIGN KEY ("x") REFERENCES "dc_clients"("id")',
    'CREATE TABLE "notes" ("id" TEXT)',
    'CREATE TYPE "Status" AS ENUM (\'A\')',
    'DROP TABLE "dc_clients"',
    'INSERT INTO "users" ("id") VALUES (\'1\')',
    'UPDATE "dc_clients" SET "name" = \'x\'',
  ])('the checker refuses %s', (stmt) => {
    expect(problem(stmt)).not.toBeNull();
  });

  it('the checker allows a dc_ foreign key that points at users', () => {
    expect(problem('ALTER TABLE "dc_members" ADD CONSTRAINT "dc_members_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id")')).toBeNull();
  });
});
