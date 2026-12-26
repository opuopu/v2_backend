/* eslint-disable */
// PreToolUse guard for the manager branch: git work stays on `manager`, and every push
// must carry a MANAGER_CHANGES.md entry. Exit 2 blocks the command and shows the message to the agent.
const { execFileSync } = require('child_process');
const path = require('path');

const BRANCH = 'manager';
const LOG = 'MANAGER_CHANGES.md';
const PROTECTED = /^(refs\/(heads|remotes)\/)?(origin\/)?(main|version-02)$/;
const OWN = /^(refs\/(heads|remotes)\/)?(origin\/)?manager$/;

function block(message) {
  process.stderr.write('Blocked by manager-guard: ' + message + '\n');
  process.exit(2);
}

function git(dir, args) {
  try {
    return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (e) {
    return null;
  }
}

// Splits a command line into simple commands, keeping quoted text (such as commit messages) as one word.
function parse(line) {
  const commands = [];
  let words = [];
  let word = null;
  let quote = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length) commands.push(words);
    words = [];
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      if (word === null) word = '';
    } else if (c === ' ' || c === '\t' || c === '\r') endWord();
    else if ('\n;|&(){}`'.includes(c)) endCommand();
    else word = (word === null ? '' : word) + c;
  }
  endCommand();
  return commands;
}

function checkPush(dir, args) {
  const flags = args.filter((a) => a.startsWith('-'));
  for (const flag of flags) {
    if (/^--(all|mirror|force|delete|tags|prune|follow-tags|branches)/.test(flag) || /^-[a-z]*[fd]/.test(flag)) {
      block('"git push ' + flag + '" is not allowed. Use: git push origin ' + BRANCH);
    }
  }
  const current = git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (current !== BRANCH) {
    block('the current branch is "' + current + '", not "' + BRANCH + '". Pushes are allowed only from ' + BRANCH + '.');
  }
  const [, ...refspecs] = args.filter((a) => !a.startsWith('-') && !/^\d?>/.test(a));
  for (const spec of refspecs) {
    if (spec.startsWith('+')) block('force pushing is not allowed.');
    const parts = spec.split(':');
    if (parts.length > 1 && parts[0] === '') block('deleting a remote branch is not allowed.');
    let target = parts[parts.length - 1];
    if (target === 'HEAD') target = current;
    if (target !== BRANCH && target !== 'refs/heads/' + BRANCH) {
      block('push target "' + target + '" is not allowed. Only: git push origin ' + BRANCH);
    }
  }
  if (!refspecs.length) {
    const upstream = git(dir, ['rev-parse', '--abbrev-ref', '@{upstream}']);
    if (upstream && upstream !== 'origin/' + BRANCH) block('name the branch: git push origin ' + BRANCH);
  }
  if (git(dir, ['rev-parse', '--verify', '-q', 'origin/' + BRANCH]) === null) return;
  const range = 'origin/' + BRANCH + '...HEAD';
  if (git(dir, ['rev-list', '--count', 'origin/' + BRANCH + '..HEAD']) === '0') return;
  if (git(dir, ['diff', '--name-only', range, '--', ':/' + LOG]) === '') {
    block(
      'there is no new entry in ' + LOG + '. Write the entry (help: node scripts/handoff-summary.js), ' +
        'commit it, then run the push as a separate command.',
    );
  }
}

function checkCommand(words, state) {
  let i = 0;
  while (i < words.length && /^([A-Za-z_]\w*=.*|sudo|command|time|nohup)$/.test(words[i])) i++;
  const name = (words[i] || '').replace(/\\/g, '/').split('/').pop().toLowerCase();
  const rest = words.slice(i + 1);

  if (name === 'cd' || name === 'pushd' || name === 'set-location') {
    const target = rest.filter((a) => !a.startsWith('-'))[0];
    if (target) state.dir = resolve(state.dir, target);
    return;
  }
  if (name === 'gh' && rest[0] === 'pr' && rest[1] === 'merge') {
    block('merging pull requests is not allowed. The developer does that.');
  }
  if (name !== 'git' && name !== 'git.exe') return;

  let dir = state.dir;
  let j = 0;
  while (j < rest.length && rest[j].startsWith('-')) {
    if (rest[j] === '-C') dir = resolve(dir, rest[++j] || '.');
    else if (rest[j] === '-c') j++;
    j++;
  }
  const sub = rest[j];
  const args = rest.slice(j + 1);
  const plain = args.filter((a) => !a.startsWith('-'));

  if (sub === 'push') checkPush(dir, args);
  if (sub === 'checkout' || sub === 'switch') {
    // "git checkout main -- file" only copies a file, so it does not switch branches.
    if (args.includes('--')) return;
    const bad = plain.find((a) => PROTECTED.test(a));
    if (bad || args.includes('-')) block('stay on the "' + BRANCH + '" branch. Do not switch to ' + (bad || 'another branch') + '.');
  }
  if (sub === 'merge' && !args.includes('--abort')) {
    block('git merge is not allowed. Ask the developer to bring in other changes.');
  }
  if (sub === 'rebase' && !args.some((a) => /^--(abort|continue|skip)$/.test(a))) {
    if (!plain.length ? args.includes('--onto') : !plain.every((a) => OWN.test(a))) {
      block('rebasing onto another branch is not allowed.');
    }
  }
  if (sub === 'pull') {
    const [, ...branches] = plain;
    if (branches.some((b) => !OWN.test(b))) block('pull only the "' + BRANCH + '" branch: git pull origin ' + BRANCH);
  }
}

// Accepts Git Bash paths such as /c/works as well as Windows paths.
function resolve(base, target) {
  const windows = process.platform === 'win32' ? target.replace(/^\/([a-zA-Z])(\/|$)/, '$1:/') : target;
  return path.resolve(base, windows);
}

let input = '';
process.stdin.on('data', (chunk) => (input += chunk));
process.stdin.on('end', () => {
  let data;
  try {
    data = JSON.parse(input);
  } catch (e) {
    process.exit(0);
  }
  const command = (data.tool_input && data.tool_input.command) || '';
  const state = { dir: data.cwd || process.cwd() };
  for (const words of parse(command)) checkCommand(words, state);
  process.exit(0);
});
