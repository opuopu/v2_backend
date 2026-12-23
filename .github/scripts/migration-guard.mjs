#!/usr/bin/env node
// ADR 0115: stops CI when a new migration can lose data, so a destructive change is never merged or deployed by accident.
//
//   node .github/scripts/migration-guard.mjs <base sha>
//
// Checks every prisma/migrations/*/migration.sql added between <base> and HEAD. It fails when one contains
// DROP TABLE, DROP COLUMN, ALTER COLUMN ... TYPE, RENAME, TRUNCATE or DROP SCHEMA/DATABASE, unless that file has the line
//   -- destructive-migration-approved: <why, and which release copied the data first>
// It always fails when a migration that already exists was edited, renamed or deleted (it has run on the live database).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const APPROVAL = /^[ \t]*--[ \t]*destructive-migration-approved:[ \t]*\S[^\n]{9,}$/im;

const RULES = [
  { name: 'DROP TABLE', re: /\bDROP\s+TABLE\b/i },
  { name: 'DROP COLUMN', re: /\bDROP\s+COLUMN\b/i },
  { name: 'ALTER COLUMN ... TYPE', re: /\bALTER\s+COLUMN\s+(?:"[^"]+"|\w+)\s+(?:SET\s+DATA\s+)?TYPE\b/i },
  { name: 'RENAME', re: /\bRENAME\b/i },
  { name: 'TRUNCATE', re: /\bTRUNCATE\b/i },
  { name: 'DROP SCHEMA/DATABASE', re: /\bDROP\s+(?:SCHEMA|DATABASE)\b/i },
];

/** SQL without comments or string contents, so a word in a comment or a value never counts. */
export function stripSql(sql) {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''");
}

/** The destructive statements in one migration, by rule name. */
export function findDestructive(sql) {
  const body = stripSql(sql);
  return RULES.filter((r) => r.re.test(body)).map((r) => r.name);
}

export const isApproved = (sql) => APPROVAL.test(sql);

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

function main() {
  let base = process.argv[2] ?? '';
  if (!base || /^0+$/.test(base)) base = 'HEAD~1';
  try {
    git('cat-file', '-e', `${base}^{commit}`);
  } catch {
    console.error(`migration-guard: base ${base} is not in this checkout (use fetch-depth: 0)`);
    process.exit(1);
  }

  const lines = git('diff', '--name-status', '--no-renames', base, 'HEAD', '--', 'prisma/migrations').split('\n').filter(Boolean);
  const problems = [];
  let checked = 0;
  for (const line of lines) {
    const [status, file] = line.split('\t');
    if (!/^prisma\/migrations\/[^/]+\/migration\.sql$/.test(file)) continue;
    if (status !== 'A') {
      problems.push(`${file}: an existing migration was ${status === 'D' ? 'deleted' : 'edited'}. It may have run on the live database; add a new migration instead.`);
      continue;
    }
    checked += 1;
    const sql = readFileSync(file, 'utf8');
    const found = findDestructive(sql);
    if (found.length === 0) continue;
    if (isApproved(sql)) {
      console.log(`migration-guard: ${file} has ${found.join(', ')}, approved in the file.`);
      continue;
    }
    problems.push(`${file}: ${found.join(', ')}`);
  }

  if (problems.length) {
    console.error('migration-guard: this change can lose data on the live database.\n');
    for (const p of problems) console.error(`  - ${p}`);
    console.error(
      '\nUse expand-then-contract (ADR 0115): add the new table or column and copy the data in one release; remove the old one in a later release.\n' +
        'When the removal is intended and the data was copied in an earlier release, add this line to the migration:\n' +
        '  -- destructive-migration-approved: <why, and which release copied the data>',
    );
    process.exit(1);
  }
  console.log(`migration-guard: ${checked} new migration(s) checked, nothing destructive.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
