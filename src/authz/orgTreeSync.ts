import { Client } from 'pg';

// ADR 0054 (T-248): every API process and the worker keep their own copy of the org tree. A change in one
// process tells the others through Postgres NOTIFY on this channel; each process LISTENs on its own connection.

export const ORG_TREE_CHANNEL = 'portal_org_tree';
const RECONNECT_MS = 5_000;

let client: Client | null = null;
let starting = false;

/**
 * Starts listening once per process. `onChange` runs on every notice, and also when the connection drops
 * (a notice may have been missed while it was down).
 */
export const listenOrgTree = (onChange: () => void, connectionString = process.env.DATABASE_URL): void => {
  if (client || starting || !connectionString) return;
  starting = true;
  const c = new Client({ connectionString });
  let failed = false;
  const retry = () => {
    if (failed) return;
    failed = true;
    if (client === c) client = null;
    onChange();
    setTimeout(() => listenOrgTree(onChange, connectionString), RECONNECT_MS).unref();
  };
  c.on('notification', (m) => {
    if (m.channel === ORG_TREE_CHANNEL) onChange();
  });
  c.on('error', () => {
    c.end().catch(() => undefined);
    retry();
  });
  c.connect()
    .then(() => c.query(`LISTEN ${ORG_TREE_CHANNEL}`))
    .then(() => {
      client = c;
    })
    .catch((err: Error) => {
      console.warn('Org tree listener failed', err.message);
      c.end().catch(() => undefined);
      retry();
    })
    .finally(() => {
      starting = false;
    });
};

/** Stops listening (tests and shutdown). */
export const stopOrgTreeListener = async (): Promise<void> => {
  const c = client;
  client = null;
  if (c) await c.end().catch(() => undefined);
};
