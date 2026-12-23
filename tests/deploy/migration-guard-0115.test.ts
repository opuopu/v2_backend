import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without types
import { findDestructive, isApproved } from '../../.github/scripts/migration-guard.mjs';

describe('ADR 0115: migration guard', () => {
  it('lets an additive migration through', () => {
    const sql = 'ALTER TABLE "User" ADD COLUMN "nick" TEXT;\nCREATE INDEX "User_nick_idx" ON "User"("nick");\nUPDATE "User" SET "nick" = "name";';
    expect(findDestructive(sql)).toEqual([]);
  });

  it.each([
    ['DROP TABLE "Old";', 'DROP TABLE'],
    ['ALTER TABLE "User" DROP COLUMN "name";', 'DROP COLUMN'],
    ['ALTER TABLE "User" ALTER COLUMN "age" SET DATA TYPE BIGINT;', 'ALTER COLUMN ... TYPE'],
    ['alter table "User" alter column age type text;', 'ALTER COLUMN ... TYPE'],
    ['ALTER TABLE "User" RENAME COLUMN "a" TO "b";', 'RENAME'],
    ['ALTER TYPE "Role" RENAME TO "Role_old";', 'RENAME'],
    ['TRUNCATE "Audit";', 'TRUNCATE'],
  ])('catches %s', (sql, rule) => {
    expect(findDestructive(sql)).toContain(rule);
  });

  it('ignores the words in comments and string values', () => {
    const sql = '-- we will DROP COLUMN later\n/* RENAME nothing */\nINSERT INTO "Note" ("text") VALUES (\'please DROP TABLE x\');';
    expect(findDestructive(sql)).toEqual([]);
  });

  it('accepts only a written approval with a reason', () => {
    expect(isApproved('-- destructive-migration-approved: name copied to nick in release 2026-12-20\nALTER TABLE "User" DROP COLUMN "name";')).toBe(true);
    expect(isApproved('-- destructive-migration-approved:\nDROP TABLE x;')).toBe(false);
    expect(isApproved('-- destructive-migration-approved: ok\nDROP TABLE x;')).toBe(false);
    expect(isApproved('DROP TABLE x;')).toBe(false);
  });
});
