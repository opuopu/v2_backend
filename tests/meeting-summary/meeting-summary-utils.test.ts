import { afterEach, describe, expect, it, vi } from 'vitest';

// ADR 0141 (T-423): the meeting summary's pure parts and the Zoom client, with a fake fetch (no network).

vi.hoisted(() => {
  process.env.ZOOM_ACCOUNT_ID = 'acc-1';
  process.env.ZOOM_CLIENT_ID = 'client-1';
  process.env.ZOOM_CLIENT_SECRET = 'zoom-secret-value';
});

import { capSentences, parseCombined, RED_FLAG_RULES } from '../../src/modules/Ai/features/meetingSummary';
import {
  checkAnswer,
  chunkLines,
  flagHint,
  isTooShort,
  lineText,
  maskQuote,
  matchZoomMeeting,
  normalise,
  parseSummaryAnswer,
  parseVtt,
  quoteInTranscript,
  readStoredSummary,
  reasonOf,
  roleOf,
  zoomRecordingKey,
  type SummaryAnswer,
} from '../../src/modules/Ai/features/meetingSummary.utils';
import { downloadTranscript, findZoomRecording, setZoomFetchForTests, ZoomError } from '../../src/modules/Ai/features/meetingSummary.zoom';

const VTT = `WEBVTT

1
00:00:01.200 --> 00:00:04.000
Rahim Uddin: Hello, thanks for joining the call today.

2
00:00:04.500 --> 00:00:07.000
Rahim Uddin: We finished the home page.

3
00:01:05.000 --> 00:01:09.000
John Client: Great. Can I pay you on PayPal directly, outside Fiverr? My number is +1 415 555 0199.

4
01:02:03.000 --> 01:02:05.000
<v Karim Ops>no name here</v>
`;

describe('Zoom link', () => {
  it('reads share and play links on any Zoom host and ignores the query', () => {
    expect(zoomRecordingKey('https://us06web.zoom.us/rec/share/AbC_12-x.Yz?pwd=secret')).toBe('share/AbC_12-x.Yz');
    expect(zoomRecordingKey('https://zoom.us/rec/play/Tok123?startTime=1')).toBe('play/Tok123');
    expect(zoomRecordingKey('https://drive.google.com/file/d/x')).toBeNull();
    expect(zoomRecordingKey('https://zoom.us.evil.com/rec/share/x')).toBeNull();
    expect(zoomRecordingKey('http://zoom.us/rec/share/x')).toBeNull();
    expect(zoomRecordingKey('https://zoom.us/j/123')).toBeNull();
    expect(zoomRecordingKey(null)).toBeNull();
  });

  it('matches the meeting by share_url or a file play_url', () => {
    const meetings = [
      { id: 1, share_url: 'https://us06web.zoom.us/rec/share/Other' },
      { id: 2, share_url: 'https://us06web.zoom.us/rec/share/Mine', recording_files: [] },
      { id: 3, share_url: 'https://zoom.us/rec/share/X', recording_files: [{ file_type: 'MP4', play_url: 'https://zoom.us/rec/play/PlayMe' }] },
    ];
    expect(matchZoomMeeting(meetings, 'https://zoom.us/rec/share/Mine?pwd=1')?.id).toBe(2);
    expect(matchZoomMeeting(meetings, 'https://us02web.zoom.us/rec/play/PlayMe')?.id).toBe(3);
    expect(matchZoomMeeting(meetings, 'https://zoom.us/rec/share/mine')).toBeNull();
    expect(matchZoomMeeting(meetings, 'https://example.com/rec/share/Mine')).toBeNull();
  });
});

describe('VTT parsing', () => {
  it('gives speaker · mm:ss · text lines, joins one speaker, handles hours and missing names', () => {
    const lines = parseVtt(VTT);
    expect(lines.map(lineText)).toEqual([
      'Rahim Uddin · 00:01 · Hello, thanks for joining the call today. We finished the home page.',
      'John Client · 01:05 · Great. Can I pay you on PayPal directly, outside Fiverr? My number is +1 415 555 0199.',
      'Speaker · 1:02:03 · no name here',
    ]);
    expect(parseVtt('WEBVTT\r\n\r\n1\r\n00:00:01.000 --> 00:00:02.000\r\nA: hi\r\n')).toEqual([{ speaker: 'A', time: '00:01', seconds: 1, text: 'hi' }]);
  });

  it('too short: under 2 turns or under 40 words', () => {
    expect(isTooShort(parseVtt(VTT))).toBe(true);
    expect(isTooShort(parseVtt(''))).toBe(true);
    const long = Array.from({ length: 6 }, (_, i) => ({ speaker: i % 2 ? 'A' : 'B', time: '00:00', seconds: 0, text: 'one two three four five six seven eight' }));
    expect(isTooShort(long)).toBe(false);
  });
});

describe('chunking', () => {
  it('keeps lines whole and every part under the limit', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `S · 00:${String(i).padStart(2, '0')} · ${'word '.repeat(20)}`);
    const parts = chunkLines(lines, 500);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(500);
    expect(parts.join('\n')).toBe(lines.join('\n'));
  });

  it('cuts a single line longer than the limit', () => {
    const parts = chunkLines(['x'.repeat(1200)], 500);
    expect(parts.map((p) => p.length)).toEqual([500, 500, 200]);
  });

  it('one short transcript is one part', () => {
    expect(chunkLines(['a', 'b'], 500)).toEqual(['a\nb']);
  });
});

describe('the model JSON', () => {
  it('reads fenced JSON and fixes types and lengths', () => {
    const a = parseSummaryAnswer(
      '```json\n{"summary": ["We met.", "We agreed."], "redFlags": [{"type": "whatsapp number", "time": "01:05", "speaker": "John (Client)", "quote": "call me", "why": "x"}, {"type": "pay", "quote": ""}], "notFlagged": [{"time": "02:00", "what": "Stripe keys for the site"}]}\n```',
    );
    expect(a.summary).toBe('We met. We agreed.');
    expect(a.redFlags).toEqual([{ type: 'Personal contact', time: '01:05', speaker: 'John (Client)', role: null, quote: 'call me', why: 'x' }]);
    expect(a.notFlagged).toEqual([{ time: '02:00', what: 'Stripe keys for the site' }]);
  });

  it('refuses text with no JSON, an empty summary or a wrong shape', () => {
    expect(() => parseSummaryAnswer('Sorry, I cannot.')).toThrow();
    expect(() => parseSummaryAnswer('{"summary": "  "}')).toThrow();
    expect(() => parseSummaryAnswer('{"summary": 5}')).toThrow();
    expect(() => parseSummaryAnswer('{"summary": "ok", "redFlags": "none"}')).toThrow();
    expect(parseCombined('{"summary": "All good."}')).toBe('All good.');
    expect(() => parseCombined('{}')).toThrow();
  });

  it('caps the summary at 5 sentences', () => {
    expect(capSentences('One. Two. Three. Four. Five. Six. Seven.')).toBe('One. Two. Three. Four. Five.');
  });
});

describe('quotes and masking', () => {
  const t = normalise('Hello there. Can I pay you on PayPal, outside Fiverr? আমার বিকাশ নাম্বার ০১৭১২৩৪৫৬৭৮ এ টাকা পাঠান। Email me at john.doe@gmail.com');

  it('a quote must be in the transcript (punctuation and case ignored, Bangla kept)', () => {
    expect(quoteInTranscript('can i pay you on paypal outside fiverr', t)).toBe(true);
    expect(quoteInTranscript('আমার বিকাশ নাম্বার', t)).toBe(true);
    expect(quoteInTranscript('send it to my bank account', t)).toBe(false);
    expect(quoteInTranscript('', t)).toBe(false);
  });

  it('a redaction marker the model copied matches any text', () => {
    expect(quoteInTranscript('Email me at [email removed]', t)).toBe(true);
    expect(quoteInTranscript('[email removed]', t)).toBe(false);
  });

  it('masks phone, account and email, keeping the last 2 digits', () => {
    expect(maskQuote('My number is +1 415 555 0199')).toBe('My number is +• ••• ••• ••99');
    expect(maskQuote('বিকাশ ০১৭১২৩৪৫৬৭৮')).toBe('বিকাশ •••••••••৭৮');
    expect(maskQuote('write to john.doe@gmail.com')).toBe('write to j•••@gmail.com');
    expect(maskQuote('the 2 pages for 30 dollars')).toBe('the 2 pages for 30 dollars');
  });
});

describe('red-flag rules', () => {
  it('personal payment, contact and moving off Fiverr read as personal', () => {
    expect(flagHint('Can I pay you on PayPal directly?')).toEqual({ type: 'Payment outside Fiverr', context: 'PERSONAL' });
    expect(flagHint('Add me on WhatsApp, my number is 01712345678')).toEqual({ type: 'Personal contact', context: 'PERSONAL' });
    expect(flagHint("Let's work directly, outside Fiverr, to save the fee")).toEqual({ type: 'Work off Fiverr', context: 'PERSONAL' });
  });

  it('the same words for the client project read as project work', () => {
    expect(flagHint('Please connect my Stripe account to the website checkout')).toEqual({ type: 'Payment outside Fiverr', context: 'PROJECT' });
    expect(flagHint('I will share the hosting cpanel login for my site')?.context ?? 'PROJECT').toBe('PROJECT');
    expect(flagHint('Put our business email on the contact page of the website, and the phone too')).toEqual({ type: 'Personal contact', context: 'PROJECT' });
    expect(flagHint('We finished the home page')).toBeNull();
  });

  it('Bangla and English mixed', () => {
    expect(flagHint('ভাই, আমার বিকাশ এ টাকা পাঠান, Fiverr fee লাগবে না')).toMatchObject({ context: 'PERSONAL' });
    expect(flagHint('আমার হোয়াটসঅ্যাপ নাম্বার দিচ্ছি')).toEqual({ type: 'Personal contact', context: 'PERSONAL' });
    expect(flagHint('ওয়েবসাইটে PayPal checkout যোগ করে দিন')).toMatchObject({ context: 'PROJECT' });
  });

  it('the prompt carries the personal vs project rule', () => {
    expect(RED_FLAG_RULES).toMatch(/PERSONAL purpose or outside Fiverr/);
    expect(RED_FLAG_RULES).toMatch(/Do NOT flag the same things when they are for the client's own project/);
    expect(RED_FLAG_RULES).toMatch(/notFlagged/);
  });

  it('checkAnswer drops invented quotes, masks, names roles, keeps project work apart and catches a missed personal ask', () => {
    const lines = [
      { speaker: 'Rahim Uddin', time: '00:10', seconds: 10, text: 'Hello John, the home page is ready for review.' },
      { speaker: 'John Smith', time: '01:05', seconds: 65, text: 'Great. Can I pay you on PayPal directly? My number is 01712345678.' },
      { speaker: 'John Smith', time: '02:00', seconds: 120, text: 'Please connect my Stripe account to the website checkout.' },
      { speaker: 'Karim Hasan', time: '03:00', seconds: 180, text: 'ভাই, আমার বিকাশ এ টাকা পাঠান, ফাইভারের বাইরে।' },
    ];
    const people = [
      { name: 'Rahim Uddin', role: 'Sales' as const },
      { name: 'Karim Hasan', role: 'Ops' as const },
      { name: 'John Smith', role: 'Client' as const },
    ];
    const answer: SummaryAnswer = {
      summary: 'We reviewed the home page.',
      redFlags: [
        { type: 'Payment outside Fiverr', time: '01:05', speaker: 'John Smith (Client)', role: null, quote: 'Can I pay you on PayPal directly? My number is 01712345678', why: 'Personal payment' },
        { type: 'Personal contact', time: '04:00', speaker: 'Rahim', role: null, quote: 'Send me your Telegram', why: 'invented' },
      ],
      notFlagged: [{ time: '02:00', what: 'Stripe account for the website checkout — that is project work' }],
    };
    const out = checkAnswer([answer, { ...answer, notFlagged: [] }], lines, people);
    expect(out.redFlags).toHaveLength(2);
    expect(out.redFlags[0]).toMatchObject({ time: '01:05', speaker: 'John Smith', role: 'Client', quote: 'Can I pay you on PayPal directly? My number is •••••••••78' });
    expect(out.redFlags[1]).toMatchObject({ time: '03:00', speaker: 'Karim Hasan', role: 'Ops', type: 'Work off Fiverr' });
    expect(out.notFlagged).toEqual([{ time: '02:00', what: 'Stripe account for the website checkout — that is project work' }]);
  });

  it('roles by full name, then by a unique first name', () => {
    const people = [{ name: 'Rahim Uddin', role: 'Sales' as const }, { name: 'Karim Hasan', role: 'Ops' as const }];
    expect(roleOf('rahim uddin', people)).toBe('Sales');
    expect(roleOf('Karim', people)).toBe('Ops');
    expect(roleOf('Somebody', people)).toBeNull();
  });
});

describe('stored text', () => {
  it('reads reasons and the stored summary back', () => {
    expect(reasonOf('{"reason":"NO_TRANSCRIPT"}')).toBe('NO_TRANSCRIPT');
    expect(reasonOf('{"reason":"WHATEVER"}')).toBe('FAILED');
    expect(reasonOf(null)).toBe('FAILED');
    expect(reasonOf('not json')).toBe('FAILED');
    expect(readStoredSummary('{"summary":"x","redFlags":[],"notFlagged":[],"durationMin":32}')).toEqual({ summary: 'x', redFlags: [], notFlagged: [], durationMin: 32 });
    expect(readStoredSummary('{"transcript":"x"}')).toBeNull();
  });
});

describe('Zoom client', () => {
  afterEach(() => setZoomFetchForTests(null));

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const LINK = 'https://us06web.zoom.us/rec/share/Mine?pwd=abc';
  const meeting = {
    id: 7,
    duration: 41,
    share_url: 'https://us06web.zoom.us/rec/share/Mine',
    recording_files: [
      { file_type: 'MP4', download_url: 'https://us06web.zoom.us/rec/download/mp4' },
      { file_type: 'TRANSCRIPT', file_extension: 'VTT', status: 'completed', download_url: 'https://us06web.zoom.us/rec/download/vtt' },
    ],
  };

  it('gets a token once, lists recordings around the date, pages, and downloads the VTT with a Bearer header', async () => {
    const seen: { url: string; auth: string | null }[] = [];
    setZoomFetchForTests((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get('authorization');
      seen.push({ url, auth });
      if (url.startsWith('https://zoom.us/oauth/token')) return json({ access_token: 'tok-1', expires_in: 3600 });
      if (url.includes('/accounts/me/recordings') && !url.includes('next_page_token')) return json({ meetings: [{ id: 1, share_url: 'https://zoom.us/rec/share/Other' }], next_page_token: 'p2' });
      if (url.includes('/accounts/me/recordings')) return json({ meetings: [meeting] });
      if (url.endsWith('/rec/download/vtt')) return new Response(VTT, { status: 200 });
      return json({}, 500);
    }) as typeof fetch);
    const rec = await findZoomRecording(LINK, new Date('2026-12-20T10:00:00Z'));
    expect(rec.id).toBe(7);
    expect(await downloadTranscript(rec)).toBe(VTT);
    expect(seen.filter((s) => s.url.startsWith('https://zoom.us/oauth/token'))).toHaveLength(1);
    expect(seen[0].auth).toBe(`Basic ${Buffer.from('client-1:zoom-secret-value').toString('base64')}`);
    const list = seen.find((s) => s.url.includes('/accounts/me/recordings'))!;
    expect(list.url).toContain('from=2026-12-17');
    expect(list.url).toContain('to=2026-12-23');
    expect(list.auth).toBe('Bearer tok-1');
    expect(seen.find((s) => s.url.endsWith('/rec/download/vtt'))!.auth).toBe('Bearer tok-1');
  });

  it('falls back to the user listing when the account listing is not allowed', async () => {
    setZoomFetchForTests((async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://zoom.us/oauth/token')) return json({ access_token: 'tok-2', expires_in: 3600 });
      if (url.includes('/accounts/me/recordings')) return json({}, 403);
      if (url.includes('/users/me/recordings')) return json({ meetings: [meeting] });
      return json({}, 500);
    }) as typeof fetch);
    expect((await findZoomRecording(LINK, new Date())).id).toBe(7);
  });

  it('NOT_ZOOM when nothing matches or the app is refused; NO_TRANSCRIPT when Zoom made none', async () => {
    setZoomFetchForTests((async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://zoom.us/oauth/token')) return json({ access_token: 'tok-3', expires_in: 3600 });
      return json({ meetings: [] });
    }) as typeof fetch);
    await expect(findZoomRecording(LINK, new Date())).rejects.toMatchObject({ reason: 'NOT_ZOOM' });
    await expect(downloadTranscript({ recording_files: [{ file_type: 'MP4', download_url: 'https://zoom.us/x' }] })).rejects.toMatchObject({ reason: 'NO_TRANSCRIPT' });
    await expect(downloadTranscript({ recording_files: [{ file_type: 'TRANSCRIPT', download_url: 'https://evil.example/x' }] })).rejects.toBeInstanceOf(ZoomError);

    setZoomFetchForTests((async () => json({ reason: 'Invalid client' }, 401)) as typeof fetch);
    await expect(findZoomRecording(LINK, new Date())).rejects.toMatchObject({ reason: 'NOT_ZOOM' });
  });

  it('never puts the token or the secret in an error message', async () => {
    setZoomFetchForTests((async (input: RequestInfo | URL) => {
      if (String(input).startsWith('https://zoom.us/oauth/token')) return json({ access_token: 'tok-secret-4', expires_in: 3600 });
      return json({}, 500);
    }) as typeof fetch);
    const err = (await findZoomRecording(LINK, new Date()).catch((e: Error) => e)) as Error;
    expect(err.message).not.toMatch(/tok-secret-4|zoom-secret-value/);
  });
});
