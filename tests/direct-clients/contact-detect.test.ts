import { describe, expect, it } from 'vitest';
import { contactSpans, findContacts, maskContacts, type DcContactKind } from '../../src/modules/DirectClient/dc.contact';

/** The pieces of text that were found, with their kind. */
const found = (text: string): [string, DcContactKind][] => findContacts(text).map((s) => [text.slice(s.start, s.end), s.kind]);
const masked = (text: string): string => maskContacts(text).text;

describe('contact detection: phones', () => {
  it.each([
    ['Call me on 01711223344 today', '01711223344'],
    ['My number +8801711223344', '+8801711223344'],
    ['Number 8801811223344 please', '8801811223344'],
    ['Try 008801911223344', '008801911223344'],
    ['Phone: +880 1711-223344', '+880 1711-223344'],
    ['Phone: 01711 223 344', '01711 223 344'],
    ['Phone: 017.1122.3344', '017.1122.3344'],
    ['Phone: (+880) 1711-223344', '(+880) 1711-223344'],
    ['Phone: +88 01711-223344', '+88 01711-223344'],
    ['নম্বর ০১৭১১২২৩৩৪৪ দিন', '০১৭১১২২৩৩৪৪'],
    ['mixed 017১১২২৩৩৪৪ ok', '017১১২২৩৩৪৪'],
    ['UK office +44 20 7946 0958', '+44 20 7946 0958'],
    ['US +1 (415) 555-2671 thanks', '+1 (415) 555-2671'],
    ['Office line 02-9123456', '02-9123456'],
    ['Mobile-01711223344', '01711223344'],
  ])('finds the number in %j', (text, piece) => {
    expect(found(text)).toEqual([[piece, 'PHONE']]);
  });

  it('finds two numbers written side by side', () => {
    expect(found('01711223344 01811223344')).toEqual([
      ['01711223344', 'PHONE'],
      ['01811223344', 'PHONE'],
    ]);
  });
});

describe('contact detection: emails', () => {
  it.each([
    ['Mail rahim.khan@gmail.com now', 'rahim.khan@gmail.com'],
    ['Write to mailto:sales@studio.com.bd', 'mailto:sales@studio.com.bd'],
    ['rahim at gmail dot com', 'rahim at gmail dot com'],
    ['rahim[at]gmail[dot]com', 'rahim[at]gmail[dot]com'],
    ['rahim (at) yahoo (dot) co (dot) uk please', 'rahim (at) yahoo (dot) co (dot) uk'],
    ['rahim @ gmail dot com', 'rahim @ gmail dot com'],
  ])('finds the email in %j', (text, piece) => {
    expect(found(text)).toEqual([[piece, 'EMAIL']]);
  });
});

describe('contact detection: contact links', () => {
  it.each([
    ['Text me wa.me/8801711223344 ok', 'wa.me/8801711223344'],
    ['https://api.whatsapp.com/send?phone=8801711223344', 'https://api.whatsapp.com/send?phone=8801711223344'],
    ['Join t.me/rahimdesigns.', 't.me/rahimdesigns'],
    ['Message m.me/rahim.k', 'm.me/rahim.k'],
    ['Call tel:+8801711223344', 'tel:+8801711223344'],
    ['skype:rahim.k?call', 'skype:rahim.k?call'],
    ['viber://chat?number=8801711223344', 'viber://chat?number=8801711223344'],
  ])('finds the link in %j', (text, piece) => {
    expect(found(text)).toEqual([[piece, 'LINK']]);
  });
});

describe('contact detection: labelled IDs', () => {
  it.each([
    ['skype: rahim.k', 'rahim.k'],
    ['Telegram: rahimdesigns', 'rahimdesigns'],
    ['tg: @rahim_k', '@rahim_k'],
    ['Insta: rahim.studio', 'rahim.studio'],
    ['instagram id: rahim.studio', 'rahim.studio'],
    ['FB: rahim.khan.92', 'rahim.khan.92'],
    ['imo: rahim22', 'rahim22'],
    ['ইমো: rahim22', 'rahim22'],
  ])('finds the ID in %j', (text, piece) => {
    expect(found(text)).toEqual([[piece, 'ID']]);
  });

  it('labels a phone number after "whatsapp:" as a phone', () => {
    expect(found('whatsapp: +880 1711 223344')).toEqual([['+880 1711 223344', 'PHONE']]);
    expect(found('Viber: 01711223344')).toEqual([['01711223344', 'PHONE']]);
  });
});

describe('contact detection: addresses', () => {
  it('masks from the keyword to the sentence end', () => {
    const text = 'Send it to House 12, Road 5, Dhanmondi. Thanks!';
    expect(found(text)).toEqual([['House 12, Road 5, Dhanmondi', 'ADDRESS']]);
  });

  it('keeps "Road no. 5" inside the address', () => {
    expect(found('Flat 4B, House no. 7, Road no. 5, Banani\nNext line')).toEqual([
      ['Flat 4B, House no. 7, Road no. 5, Banani', 'ADDRESS'],
    ]);
  });

  it('finds a city with a postcode and the street before it', () => {
    expect(found('Deliver: 12/A Green Road, Dhaka 1205. Thanks')).toEqual([['12/A Green Road, Dhaka 1205', 'ADDRESS']]);
    expect(found('Mirpur DOHS, Dhaka-1216')).toEqual([['Mirpur DOHS, Dhaka-1216', 'ADDRESS']]);
  });

  it('finds Bangla addresses', () => {
    expect(found('বাড়ি ১২, রোড ৫, ধানমন্ডি')).toEqual([['বাড়ি ১২, রোড ৫, ধানমন্ডি', 'ADDRESS']]);
  });

  it('finds a labelled address', () => {
    expect(found('Address: Green Road, Dhanmondi')).toEqual([['Green Road, Dhanmondi', 'ADDRESS']]);
  });

  it('does not treat a year after a city as a postcode', () => {
    expect(found('The Dhaka 2026 event went well')).toEqual([]);
  });
});

describe('contact detection: things that are not contacts', () => {
  it.each([
    'The price is BDT 15000 for the logo',
    'Budget 15,000 tk total',
    'Paid ৳ 2500 already',
    'Fiverr shows $120',
    'Due 31/12/2026',
    'Due 2026-12-31',
    'Due 31.12.2026',
    'Meeting at 10:30 tomorrow',
    'Check order #45821',
    'Invoice INV-2026-0012 is paid',
    'Order FO1234ABCD is open',
    'Write 5000 words please',
    'Back in 2027',
    'Code 1234567 is short',
    'Files: https://drive.google.com/file/d/0171122334455/view',
    'Design: figma.com/file/abc123 and github.com/team/repo',
    'Thanks @rahim for the files',
    'We meet at noon',
    'Version v1.20261231 shipped',
    '',
  ])('finds nothing in %j', (text) => {
    expect(findContacts(text)).toEqual([]);
  });

  it('is safe with null and undefined', () => {
    expect(findContacts(null as unknown as string)).toEqual([]);
    expect(maskContacts(undefined as unknown as string)).toEqual({ text: '', spans: [] });
  });
});

describe('maskContacts', () => {
  it('replaces each item with its label and returns positions in the new text', () => {
    const text = 'Hi, call 01711223344 or mail rahim@gmail.com. Skype: rahim.k';
    const { text: out, spans } = maskContacts(text);
    expect(out).toBe('Hi, call Phone hidden or mail Email hidden. Skype: Contact ID hidden');
    expect(spans.map((s) => [out.slice(s.start, s.end), s.kind])).toEqual([
      ['Phone hidden', 'PHONE'],
      ['Email hidden', 'EMAIL'],
      ['Contact ID hidden', 'ID'],
    ]);
  });

  it('masks links, addresses and Bangla numbers in one message', () => {
    const text = 'wa.me/8801711223344\nHouse 3, Road 9, Gulshan\nনম্বর ০১৮১১২২৩৩৪৪';
    expect(masked(text)).toBe('Contact link hidden\nAddress hidden\nনম্বর Phone hidden');
  });

  it('leaves a message without contacts unchanged', () => {
    const text = 'Please send the final logo files by 31/12/2026, budget BDT 15000.';
    expect(maskContacts(text)).toEqual({ text, spans: [] });
  });

  it('never cuts a word', () => {
    const text = 'abc01711223344 and rahim@gmail.comx';
    for (const s of findContacts(text)) {
      expect(/[A-Za-z0-9]/.test(text[s.start - 1] ?? ' ') && /[A-Za-z0-9]/.test(text[s.start])).toBe(false);
    }
  });
});

describe('contactSpans', () => {
  it('gives positions in the original text, sorted and not overlapping', () => {
    const text = 'Email rahim@gmail.com, phone +8801711223344, tg: @rahim';
    const spans = contactSpans(text);
    expect(spans).toEqual(findContacts(text));
    expect(spans.map((s) => text.slice(s.start, s.end))).toEqual(['rahim@gmail.com', '+8801711223344', '@rahim']);
    for (let i = 1; i < spans.length; i++) expect(spans[i].start).toBeGreaterThanOrEqual(spans[i - 1].end);
  });
});

describe('speed', () => {
  it('handles a 50 KB message quickly', () => {
    const chunks = [
      'a'.repeat(20000),
      '1'.repeat(10000),
      ' at '.repeat(2000),
      'house '.repeat(1000),
      '0171 '.repeat(1000),
      'x.'.repeat(2000),
    ];
    const text = chunks.join(' ');
    expect(text.length).toBeGreaterThan(50000);
    const t0 = Date.now();
    findContacts(text);
    maskContacts(text);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
