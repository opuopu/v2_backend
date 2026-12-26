/* eslint-disable */
// Prints what the manager branch adds on top of origin/main, to help write the MANAGER_CHANGES.md entry.
// Usage: node scripts/handoff-summary.js
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

function git(...args) {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=off', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trimEnd();
  } catch (e) {
    return '';
  }
}

let root = path.join(__dirname, '..');
const base = git('merge-base', 'origin/main', 'HEAD');
if (!base) {
  console.log('Cannot find origin/main. Run: git fetch origin');
  process.exit(1);
}
const read = (file) => (fs.existsSync(path.join(root, file)) ? fs.readFileSync(path.join(root, file), 'utf8') : '');
const lines = (text) => text.split('\n').filter(Boolean);
const section = (title, rows) => console.log('\n## ' + title + '\n' + (rows.length ? rows.join('\n') : 'none'));

section('Commits on this branch that are not in main', lines(git('log', '--oneline', 'origin/main..HEAD')));
section('Not committed yet', lines(git('status', '--porcelain')));

// Committed and uncommitted changes, plus new files that git does not track yet.
const changed = [...new Set([...lines(git('diff', '--name-only', base)), ...lines(git('ls-files', '--others', '--exclude-standard'))])].sort();
const groups = {};
for (const file of changed) {
  const parts = file.split('/');
  const key = parts.length > 1 ? parts.slice(0, Math.min(parts.length - 1, 3)).join('/') : '(top folder)';
  (groups[key] = groups[key] || []).push('  ' + parts[parts.length - 1]);
}
section('Changed files', Object.entries(groups).map(([key, files]) => key + '\n' + files.join('\n')));

if (fs.existsSync(path.join(root, 'prisma'))) {
  const migrations = changed.filter((f) => /^prisma\/migrations\/[^/]+\/migration\.sql$/.test(f));
  section(
    'Database migrations',
    migrations.map((file) => {
      const sql = read(file);
      const existed = git('cat-file', '-t', base + ':' + file) === 'blob';
      const risky = /\b(DROP|RENAME|TRUNCATE)\b|ALTER\s+COLUMN\s+\S+\s+(SET\s+DATA\s+)?TYPE/i.test(sql);
      const first = lines(sql.replace(/\r/g, '')).filter((l) => !l.startsWith('--')).slice(0, 5);
      return [
        file.split('/')[2],
        existed ? '  WARNING: an existing migration was changed or deleted. Undo this.' : '',
        risky ? '  WARNING: this migration can lose data (DROP/RENAME/TRUNCATE/type change).' : '',
        ...first.map((l) => '  ' + l),
      ].filter(Boolean).join('\n');
    }),
  );
}

const pkg = (text) => {
  const json = JSON.parse(text || '{}');
  return { ...json.dependencies, ...json.devDependencies };
};
const before = pkg(git('show', base + ':package.json'));
const after = pkg(read('package.json'));
section(
  'Package changes',
  Object.keys({ ...before, ...after })
    .filter((name) => before[name] !== after[name])
    .map((name) => name + ': ' + (before[name] || 'new') + ' -> ' + (after[name] || 'removed')),
);

const names = (text) => text.split('\n').map((l) => (l.match(/^\s*#?\s*([A-Z][A-Z0-9_]+)=/) || [])[1]).filter(Boolean);
const old = new Set(names(git('show', base + ':.env.example')));
section('New names in .env.example', [...new Set(names(read('.env.example')))].filter((n) => !old.has(n)));
