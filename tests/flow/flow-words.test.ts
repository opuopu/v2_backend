import { describe, expect, it } from 'vitest';
import { spreadDates } from '../../src/modules/Flow/flow.checklist';
import { matchProjectType } from '../../src/modules/Flow/flow.projectTypes';
import { DEFAULT_RESTRICTED_WORDS, EMAIL_FOUND, findRestricted, PHONE_FOUND } from '../../src/modules/Flow/flow.words';

// ADR 0102 (T-382): the pure parts. Restricted words, email and phone detection; checklist dates; type matching.

const W = DEFAULT_RESTRICTED_WORDS;
const found = (text: string, allow: string[] = []) => findRestricted(text, W, allow);

describe('restricted words', () => {
  it('finds a listed word as a whole word, in any case', () => {
    expect(found('Message me on WhatsApp please')).toEqual(['whatsapp']);
    expect(found('You can Pay   Directly, outside Fiverr.')).toEqual(['outside fiverr', 'pay directly']);
    expect(found('Send it by bank\ntransfer')).toEqual(['bank transfer']);
  });

  it('does not find a word inside another word', () => {
    expect(found('We are emailing templates and the skyper module is done')).toEqual([]);
    expect(found('The telegrams page and paypals mock are ready')).toEqual([]);
  });

  it('finds an email address', () => {
    expect(found('Reach me at rakib.h+work@example.co.uk today')).toEqual([EMAIL_FOUND]);
    expect(found('Use the @media rule and user@ placeholder')).toEqual([]);
  });

  it('finds phone numbers in the usual shapes', () => {
    for (const t of ['Ring 01711123456 now', 'My number: +880 1711-123456', 'Tel (555) 123-4567 ext', '+1 555 123 4567', 'no:+44 20 7946 0958', '017 1112 3456']) {
      expect(found(t), t).toEqual([PHONE_FOUND]);
    }
  });

  it('does not read order numbers, dates, prices, sizes, ids or web addresses as a phone number', () => {
    for (const t of [
      'Order #1234567890123 is ready',
      'order 12345678901 delivered',
      'FO71234567890AB is the order',
      'Done on 2026-12-18 at 10:30, due 18/12/2026',
      'The price is $1,250,000.00 or 12500000 BDT',
      'Budget 1500000000 USD, 100% done',
      'Images are 1920x1080 and 1200 x 630',
      'See https://example.com/p/01711123456/view and www.example.com/0171112345678',
      'Build 3f2a1b4c-1234-5678-9012-123456789012 passed',
      'Fixed 12 bugs, 3400 lines, 250 pages',
      'Version 10.2.33 on port 8080',
    ]) {
      expect(found(t), t).toEqual([]);
    }
  });

  it("never reads the project's own order number as a phone number", () => {
    expect(found('Delivery for 880171112345 is attached')).toEqual([PHONE_FOUND]);
    expect(found('Delivery for 880171112345 is attached', ['880171112345'])).toEqual([]);
  });

  it('names everything it found, words first', () => {
    expect(found('Skype me or call me: 01711123456, a@b.io')).toEqual(['skype', 'call me', EMAIL_FOUND, PHONE_FOUND]);
  });

  it('an empty list still blocks an email address and a phone number', () => {
    expect(findRestricted('whatsapp a@b.io', [])).toEqual([EMAIL_FOUND]);
  });
});

describe('checklist dates', () => {
  it('spreads evenly to the due date and never after it', () => {
    expect(spreadDates(4, '2026-12-01', '2026-12-09')).toEqual(['2026-12-03', '2026-12-05', '2026-12-07', '2026-12-09']);
    const many = spreadDates(7, '2026-12-01', '2026-12-04') as string[];
    expect(many[6]).toBe('2026-12-04');
    expect(many.every((d, i) => d <= '2026-12-04' && d >= '2026-12-01' && (i === 0 || d >= many[i - 1]))).toBe(true);
  });

  it('no due date gives no dates; due today or overdue gives the due date', () => {
    expect(spreadDates(2, '2026-12-01', null)).toEqual([null, null]);
    expect(spreadDates(2, '2026-12-01', '2026-12-01')).toEqual(['2026-12-01', '2026-12-01']);
    expect(spreadDates(2, '2026-12-10', '2026-12-01')).toEqual(['2026-12-01', '2026-12-01']);
  });
});

describe('project type matching', () => {
  const types = [
    { name: 'Common', matchWords: [], isCommon: true },
    { name: 'Website', matchWords: ['website development', 'cms', 'fsd'], isCommon: false },
    { name: 'App', matchWords: ['app development'], isCommon: false },
    { name: 'Ads', matchWords: ['dm', 'meta ads'], isCommon: false },
  ];
  const name = (c: string | null) => matchProjectType(types, c)?.name ?? null;

  it('matches whole words in the category text, any case', () => {
    expect(name('Website Development')).toBe('Website');
    expect(name('FSD - custom')).toBe('Website');
    expect(name('DM')).toBe('Ads');
    expect(name('Mobile App Development')).toBe('App');
  });

  it('matches nothing inside another word, and nothing on an empty text', () => {
    expect(name('Admin panel')).toBeNull();
    expect(name('')).toBeNull();
    expect(name(null)).toBeNull();
  });
});
