# Working on the manager branch (backend)

This is for the client manager and the AI agent helping them.

## Rules

- Always work on the branch `manager`. Check with `git branch --show-current`.
- Never switch to, merge, rebase onto or push to any other branch. `main` is the live system.
- Push only with `git push origin manager`. Never force push.
- Never put passwords, keys or `.env` values into code, commits or `MANAGER_CHANGES.md`.

## After each piece of work

The agent does all of this, even if the manager does not ask.

1. Run the checks and fix what fails:
   - `npm run build`
   - `npm run lint`
   - `npm test`
2. Run `node scripts/handoff-summary.js` to help write the entry.
3. Add an entry to `MANAGER_CHANGES.md` in plain words. If something still fails or is not finished, say so there.
4. Commit your work and the entry.
5. Run `git push origin manager` as a separate command.

If the backend and the frontend both changed, do these steps in **both** folders.

## Database rules

Real data is live, so these are strict.

- Change the database only by editing `prisma/schema.prisma` and creating a **new** migration with `npm run db:migrate`.
- Never edit or delete a migration that already exists.
- Never DROP, RENAME or TRUNCATE anything, and never change the type of a column. Add new tables or columns instead. If a change needs this, stop and tell the developer.
- Never run `prisma migrate reset`. If a command asks to reset the database, answer **no**.
- Write the migration folder name and what it adds in your `MANAGER_CHANGES.md` entry.

## Safety check

`.claude/hooks/manager-guard.js` stops the agent from pushing to another branch or pushing without an entry. Do not remove or change it. If it blocks you, follow its message.
It works only when Claude is opened inside this folder (`backend`), so open this folder, not the one above it.
