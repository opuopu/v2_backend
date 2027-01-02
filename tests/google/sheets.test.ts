import crypto from 'crypto';
import { describe, expect, it } from 'vitest';
import { findHeaders } from '../../src/lib/google/headers';
import { createSheetsClient, parseServiceAccount, SheetNotSharedError, SheetNotWritableError, SheetsError } from '../../src/lib/google/sheetsClient';

const HEADERS = [
  'Order Number',
  'E. ID',
  'Employee Name',
  'Delivered By',
  'Order status',
  'Incoming Date',
  'Profile Name',
  'Client User ID',
];

describe('findHeaders', () => {
  it('maps required and optional columns by name', () => {
    const r = findHeaders([...HEADERS, 'Category', 'Deli_Last_Time']);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.columns.optional.orderNumber).toBe(0);
      expect(r.columns.required.clientUserId).toBe(7);
      expect(r.columns.optional.category).toBe(8);
      expect(r.columns.optional.deadline).toBe(9);
      expect(r.columns.optional.value).toBeUndefined();
    }
  });

  it('survives moved, added and extra columns, and ignores case and spaces', () => {
    const shuffled = ['Notes', '  client user id ', 'ORDER   NUMBER', 'Sum', ...HEADERS.slice(1, 7)];
    const r = findHeaders(shuffled);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.columns.optional.orderNumber).toBe(2);
      expect(r.columns.required.clientUserId).toBe(1);
    }
  });

  it('lists every missing required header', () => {
    const r = findHeaders(['Order Number', 'Category']);
    expect(r).toEqual({ ok: false, missing: ['Profile Name', 'Client User ID'] });
  });

  it('uses the first column when a header repeats', () => {
    const r = findHeaders([...HEADERS, 'Order Number']);
    expect(r.ok && r.columns.optional.orderNumber).toBe(0);
  });
});

describe('findHeaders with the real sheet layout', () => {
  const real = ['', 'Employee Name', 'Sales Department', 'Incoming Date', 'Profile Name', 'Client User ID', 'Order Number', 'Order status', 'Delivered By'];

  it('takes the unnamed column just before Employee Name as the employee ID', () => {
    const r = findHeaders(real);
    expect(r.ok && r.columns.optional.employeeId).toBe(0);
  });

  it('prefers a real E. ID header when there is one', () => {
    const r = findHeaders(['x', ...real.slice(1), 'E.ID']);
    expect(r.ok && r.columns.optional.employeeId).toBe(real.length);
  });

  it('leaves E. ID out when there is neither a header nor a blank column before Employee Name', () => {
    const r = findHeaders(['Notes', ...real.slice(1)]);
    expect(r.ok && r.columns.optional.employeeId).toBeUndefined();
  });
});

describe('service account', () => {
  it('refuses a missing or broken key without echoing it', () => {
    expect(() => parseServiceAccount(null)).toThrow(SheetsError);
    expect(() => parseServiceAccount('{bad')).toThrow('not valid JSON');
    expect(() => parseServiceAccount('{"client_email":"x"}')).toThrow('client_email and private_key');
    try {
      parseServiceAccount('{"client_email":"nope","private_key":"SECRET-KEY-TEXT"}');
    } catch (e) {
      expect(String(e)).not.toContain('SECRET-KEY-TEXT');
    }
  });
});

describe('sheets client', () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const account = {
    client_email: 'reader@project.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };

  const makeFetch = (values: unknown[][] | undefined, status = 200) => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.includes('oauth2')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }));
      return new Response(JSON.stringify({ values }), { status });
    }) as unknown as typeof fetch;
    return { fetchFn, calls };
  };

  it('reads a tab in one call as text', async () => {
    const { fetchFn, calls } = makeFetch([HEADERS, ['A1', 5, null]]);
    const client = createSheetsClient(account, { fetchFn });
    const rows = await client.readTab('sheetid', "Income 'Dec'");
    expect(rows[1]).toEqual(['A1', '5', '']);
    const sheetCall = calls.find((c) => c.url.includes('sheets.googleapis.com'))!;
    expect(sheetCall.url).toContain('valueRenderOption=FORMATTED_VALUE');
    expect(sheetCall.url).toContain(encodeURIComponent("'Income ''Dec'''"));
    expect((sheetCall.init?.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    expect(String(calls[0].init?.body)).not.toContain('PRIVATE KEY');
    expect(calls.filter((c) => c.url.includes('sheets.googleapis.com'))).toHaveLength(1);
  });

  it('asks for the Sheets scope (ADR 0151: writes need it) and reuses the token', async () => {
    const { fetchFn, calls } = makeFetch([[]]);
    const client = createSheetsClient(account, { fetchFn });
    await client.readTab('s', 't');
    await client.readTab('s', 't');
    expect(calls.filter((c) => c.url.includes('oauth2'))).toHaveLength(1);
    const assertion = new URLSearchParams(String(calls[0].init?.body)).get('assertion')!;
    const claims = JSON.parse(Buffer.from(assertion.split('.')[1], 'base64url').toString());
    expect(claims.scope).toBe('https://www.googleapis.com/auth/spreadsheets');
  });

  describe('links hidden behind words in the Instruction Sheet column', () => {
    const tab = [['Client User ID', 'Instruction Sheet'], ['a', 'file name'], ['b', 'https://plain.test/x'], ['c', 'Tip'], ['d', 'part'], ['e', 'cell']];
    const chip = { chipRuns: [{ chip: {} }, { chip: { richLinkProperties: { uri: 'https://docs.test/chip' } } }] };
    const cells = [{}, chip, {}, {}, { textFormatRuns: [{ format: { link: { uri: 'https://docs.test/part' } } }] }, { hyperlink: 'https://docs.test/cell' }];
    const withLinks = (status: number) => {
      const urls: string[] = [];
      const fetchFn = (async (url: string) => {
        urls.push(url);
        if (url.includes('oauth2')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }));
        if (url.includes('/values/')) return new Response(JSON.stringify({ values: tab }));
        return new Response(JSON.stringify({ sheets: [{ data: [{ rowData: cells.map((v) => ({ values: [v] })) }] }] }), { status });
      }) as unknown as typeof fetch;
      return { client: createSheetsClient(account, { fetchFn }), urls };
    };

    it('reads the address of a chip, a linked word and a linked cell, and keeps words with no link', async () => {
      const { client, urls } = withLinks(200);
      expect((await client.readTab('s', 't')).slice(1).map((r) => r[1])).toEqual(['https://docs.test/chip', 'https://plain.test/x', 'Tip', 'https://docs.test/part', 'https://docs.test/cell']);
      expect(new URL(urls[2]).searchParams.get('ranges')).toBe("'t'!B:B");
    });

    it('keeps the words when the links cannot be read', async () => {
      expect((await withLinks(500).client.readTab('s', 't'))[1][1]).toBe('file name');
    });
  });

  it('turns an empty tab into no rows and access errors into a clear message', async () => {
    expect(await createSheetsClient(account, { fetchFn: makeFetch(undefined).fetchFn }).readTab('s', 't')).toEqual([]);
    // ADR 0117: a 403 means the sheet is not shared, and names the account to share it with.
    const denied = createSheetsClient(account, { fetchFn: makeFetch(undefined, 403).fetchFn }).readTab('s', 't');
    await expect(denied).rejects.toBeInstanceOf(SheetNotSharedError);
    await expect(denied).rejects.toThrow(`The KAM sheet is not shared with the portal. Share it as Viewer with ${account.client_email}, then try again.`);
    await expect(
      createSheetsClient(account, { fetchFn: makeFetch(undefined, 404).fetchFn }).readTab('s', 't'),
    ).rejects.toThrow('cannot be found (404)');
  });

  describe('ADR 0151: dropdown options, cell reads and writes', () => {
    const route = (answer: (url: string, init?: RequestInit) => Response) => {
      const calls: { url: string; init?: RequestInit }[] = [];
      const fetchFn = (async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        if (url.includes('oauth2')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }));
        return answer(url, init);
      }) as unknown as typeof fetch;
      return { client: createSheetsClient(account, { fetchFn, wait: async () => undefined }), calls: () => calls.filter((c) => !c.url.includes('oauth2')) };
    };

    it('reads the first dropdown list of the column', async () => {
      const list = { type: 'ONE_OF_LIST', values: [{ userEnteredValue: 'Team Astra | Rabby' }, { userEnteredValue: ' ' }, { userEnteredValue: 'Game Rangers | Rafsan' }] };
      const { client, calls } = route(() => new Response(JSON.stringify({ sheets: [{ data: [{ rowData: [{ values: [{}] }, { values: [{ dataValidation: { condition: list } }] }] }] }] })));
      expect(await client.listOptions('s', 'Jan', 3)).toEqual(['Team Astra | Rabby', 'Game Rangers | Rafsan']);
      expect(new URL(calls()[0].url).searchParams.get('ranges')).toBe("'Jan'!D2:D201");
    });

    it('a dropdown from a range on another tab: reads that range and keeps its non-empty values', async () => {
      const cond = { type: 'ONE_OF_RANGE', values: [{ userEnteredValue: "='Team List'!$A$2:$A$50" }] };
      const { client, calls } = route((url) =>
        url.includes('/values/')
          ? new Response(JSON.stringify({ values: [['Team Astra | Rabby'], [''], ['Binary Bards | Sakib'], [' Game Rangers | Rafsan ']] }))
          : new Response(JSON.stringify({ sheets: [{ data: [{ rowData: [{ values: [{ dataValidation: { condition: cond } }] }] }] }] })),
      );
      expect(await client.listOptions('s', 'Income/Delivered January 2027', 16)).toEqual(['Team Astra | Rabby', 'Binary Bards | Sakib', 'Game Rangers | Rafsan']);
      expect(decodeURIComponent(new URL(calls()[1].url).pathname)).toContain("/values/'Team List'!$A$2:$A$50");
    });

    it('a dropdown from a range with no tab name reads it on the same tab', async () => {
      const cond = { type: 'ONE_OF_RANGE', values: [{ userEnteredValue: '=$Z$2:$Z$9' }] };
      const { client, calls } = route((url) =>
        url.includes('/values/') ? new Response(JSON.stringify({ values: [['Neural Nexus | Tanim']] })) : new Response(JSON.stringify({ sheets: [{ data: [{ rowData: [{ values: [{ dataValidation: { condition: cond } }] }] }] }] })),
      );
      expect(await client.listOptions('s', 'Jan', 3)).toEqual(['Neural Nexus | Tanim']);
      expect(decodeURIComponent(new URL(calls()[1].url).pathname)).toContain("/values/'Jan'!$Z$2:$Z$9");
    });

    it('reads single cells and writes them in one batchUpdate as typed text', async () => {
      const { client, calls } = route((url) => (url.includes('batchGet') ? new Response(JSON.stringify({ valueRanges: [{ values: [['x']] }, {}] })) : new Response('{}')));
      expect([...(await client.readCells('s', 'Jan', ['D2', 'D3']))]).toEqual([['D2', 'x'], ['D3', '']]);
      await client.writeCells('s', 'Jan', [{ cell: 'D3', value: 'Team Astra | Rabby' }]);
      const write = calls()[1];
      expect(write.url).toContain('/values:batchUpdate');
      expect(write.init?.method).toBe('POST');
      expect(JSON.parse(String(write.init?.body))).toEqual({ valueInputOption: 'RAW', data: [{ range: "'Jan'!D3", values: [['Team Astra | Rabby']] }] });
    });

    it('a refused write names the account to share as Editor; 429 is tried once more', async () => {
      const denied = route(() => new Response('{}', { status: 403 }));
      const w = denied.client.writeCells('s', 'Jan', [{ cell: 'D3', value: 'x' }]);
      await expect(w).rejects.toBeInstanceOf(SheetNotWritableError);
      await expect(w).rejects.toThrow(`The portal can't write to the sheet: share it as Editor with ${account.client_email}`);

      let n = 0;
      const busy = route(() => new Response('{}', { status: ++n === 1 ? 429 : 200 }));
      await busy.client.writeCells('s', 'Jan', [{ cell: 'D3', value: 'x' }]);
      expect(busy.calls()).toHaveLength(2);
      const down = route(() => new Response('{}', { status: 503 }));
      await expect(down.client.writeCells('s', 'Jan', [{ cell: 'D3', value: 'x' }])).rejects.toThrow('503');
      expect(down.calls()).toHaveLength(2);
    });
  });
});
