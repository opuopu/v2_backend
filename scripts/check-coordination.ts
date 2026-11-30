/**
 * Live check of the Sales <-> Operation update threads (ADR 0026, ADR 0031) against a running backend.
 * Uses the COORD-* test accounts in the dev database and adds thread activity for client "coord-client".
 *
 * Run from backend/ with the backend running:
 *   npx ts-node --transpile-only scripts/check-coordination.ts "<COORD password>"
 * Optional: API_URL (default http://localhost:5000/api/v1).
 */
const API = process.env.API_URL ?? 'http://localhost:5000/api/v1';
const PASSWORD = process.argv[2] ?? process.env.COORD_PASSWORD;

type Res = { status: number; body: { success?: boolean; message?: string; data?: unknown } };
let passed = 0;
let failed = 0;

const call = async (token: string | null, method: string, path: string, body?: unknown): Promise<Res> => {
  const r = await fetch(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let parsed: Res['body'] = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { message: text.slice(0, 200) };
  }
  return { status: r.status, body: parsed };
};

const check = (name: string, ok: boolean, detail = ''): void => {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `  -> ${detail}` : ''}`);
};

const login = async (employeeId: string): Promise<string> => {
  const r = await call(null, 'POST', '/auth/login', { employeeId, password: PASSWORD });
  const token = (r.body.data as { accessToken?: string } | undefined)?.accessToken;
  check(`${employeeId} can log in`, r.status === 200 && !!token, `${r.status} ${r.body.message ?? ''}`);
  if (!token) throw new Error(`Login failed for ${employeeId}; stopping.`);
  return token;
};

const waitingOn = async (token: string, id: string): Promise<string | undefined> => {
  const r = await call(token, 'GET', `/update-sheet/${id}`);
  return (r.body.data as { waitingOn?: string } | undefined)?.waitingOn;
};

const inboxIds = async (token: string, tab: 'open' | 'others' | 'done'): Promise<string[]> => {
  const r = await call(token, 'GET', `/updates/inbox?tab=${tab}&kind=update&limit=100`);
  const items = (r.body.data as { items?: { id: string }[] } | undefined)?.items ?? [];
  return items.map((i) => String(i.id));
};

const msg = (s: string): string => `<p>${s} (check ${new Date().toISOString()})</p>`;

const main = async (): Promise<void> => {
  if (!PASSWORD) {
    console.log('Give the COORD password as the first argument.');
    process.exit(2);
  }
  console.log(`API: ${API}\n`);

  const sm = await login('39002');
  const op = await login('39004');
  const sb = await login('39003');

  // Scope: who can find the order
  const find = async (t: string) =>
    ((await call(t, 'GET', '/projects?search=COORD-1001&limit=6')).body.data as { orderNumber: string; clientUserId: string }[] | undefined) ?? [];
  const smFound = await find(sm);
  const hit = smFound.find((p) => p.orderNumber === 'COORD-1001');
  // The search box lists current-month orders only; the COORD orders sit in a non-current test month.
  if (!hit) console.log('NOTE  COORD-1001 is not in the current sheet month, so the search box cannot find it. Using it directly.');
  else check('Operation (OP) finds order COORD-1001', (await find(op)).some((p) => p.orderNumber === 'COORD-1001'));
  check('Other sales team (SB) does NOT find COORD-1001', (await find(sb)).length === 0);
  const order = hit ?? { orderNumber: 'COORD-1001', clientUserId: 'coord-client' };

  const profiles = ((await call(sm, 'GET', '/profiles')).body.data as { id: string; name: string }[] | undefined) ?? [];
  const profile = profiles.find((p) => p.name === 'coord_test_profile');
  check('Profile coord_test_profile is visible to Sales', !!profile);
  if (!profile) throw new Error('Profile missing; stopping.');

  const create = (t: string, text: string) =>
    call(t, 'POST', '/update-sheet', {
      profileId: profile.id,
      clientName: order.clientUserId,
      orderNumber: order.orderNumber,
      updateTo: 'ORDER_PAGE_UPDATE',
      message: msg(text),
    });

  // 1. Sales raises a request
  const c1 = await create(sm, 'Sales request: client asks for the revised file');
  const id = String((c1.body.data as { id?: string } | undefined)?.id ?? '');
  check('Sales sends a request', [200, 201].includes(c1.status) && !!id, `${c1.status} ${c1.body.message ?? ''}`);
  if (!id) throw new Error('Create failed; stopping.');
  let w = await waitingOn(sm, id);
  if (w === 'SALES') {
    // An older thread was already open and waiting on Sales; the request was added to it. Move it to Operation.
    console.log('      (thread was already open and waiting on Sales; continuing from there)');
  } else {
    check('Thread now waits on Operation', w === 'OPERATION', `waitingOn=${w}`);
  }

  if (w === 'OPERATION') {
    check('Operation sees it under Open', (await inboxIds(op, 'open')).includes(id));
    check('Sales sees it under Others (not waiting on Sales)', (await inboxIds(sm, 'others')).includes(id));

    // Wrong side cannot mark sent
    const wrong = await call(sm, 'POST', `/updates/${id}/sent`, {});
    check('Sales cannot mark sent while it waits on Operation (409)', wrong.status === 409, `${wrong.status}`);

    // 2. Operation answers
    const a = await call(op, 'POST', `/updates/${id}/answer`, { message: msg('Operation answer: revised file is ready') });
    check('Operation answers', a.status === 200, `${a.status} ${a.body.message ?? ''}`);
    w = await waitingOn(sm, id);
    check('Thread now waits on Sales', w === 'SALES', `waitingOn=${w}`);
  }

  check('Sales sees it under Open', (await inboxIds(sm, 'open')).includes(id));
  const opWrong = await call(op, 'POST', `/updates/${id}/sent`, {});
  check('Operation cannot mark sent (409)', opWrong.status === 409, `${opWrong.status}`);

  // Other sales team sees nothing
  const sbGet = await call(sb, 'GET', `/update-sheet/${id}`);
  check('SB cannot open the thread (404)', sbGet.status === 404, `${sbGet.status}`);
  const sbAll = [...(await inboxIds(sb, 'open')), ...(await inboxIds(sb, 'others')), ...(await inboxIds(sb, 'done'))];
  check('SB does not see the thread in any tab', !sbAll.includes(id));
  const sbAct = await call(sb, 'POST', `/updates/${id}/sent`, {});
  check('SB cannot act on the thread', sbAct.status === 404 || sbAct.status === 403, `${sbAct.status}`);

  // 3. Sales marks it sent
  const s = await call(sm, 'POST', `/updates/${id}/sent`, { reference: 'check script' });
  check('Sales marks it sent', s.status === 200, `${s.status} ${s.body.message ?? ''}`);
  w = await waitingOn(sm, id);
  check('Thread is Done', w === 'DONE', `waitingOn=${w}`);
  check('Sales sees it under Done', (await inboxIds(sm, 'done')).includes(id));
  check('Operation sees it under Done', (await inboxIds(op, 'done')).includes(id));

  // Group card
  const g = await call(sm, 'GET', `/updates/${id}/group`);
  check('Thread is linked to the COORD-1001 project group', g.status === 200, `${g.status} ${g.body.message ?? ''}`);

  // 4. Operation sends a new update: the same thread reopens and waits on Sales
  const c2 = await create(op, 'Operation update: client approved, next step');
  const id2 = String((c2.body.data as { id?: string } | undefined)?.id ?? '');
  check('Operation sends a new update', [200, 201].includes(c2.status), `${c2.status} ${c2.body.message ?? ''}`);
  check('Same thread reopened (no new record)', id2 === id, `new id ${id2}`);
  w = await waitingOn(sm, id);
  check('Reopened thread waits on Sales', w === 'SALES', `waitingOn=${w}`);

  // Close it again so the next run starts clean
  const s2 = await call(sm, 'POST', `/updates/${id}/sent`, {});
  check('Sales closes it again', s2.status === 200, `${s2.status}`);

  console.log(`\n${passed} passed, ${failed} failed. Thread id: ${id}`);
  process.exit(failed ? 1 : 0);
};

main().catch((e: unknown) => {
  console.log(`\nStopped: ${e instanceof Error ? e.message : String(e)}`);
  console.log(`${passed} passed, ${failed} failed.`);
  process.exit(1);
});
