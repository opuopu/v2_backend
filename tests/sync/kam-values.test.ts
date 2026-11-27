import { describe, expect, it } from 'vitest';
import { readCents, readDate, readDhakaDateTime, readStatus } from '../../src/modules/Sync/kam.values';

describe('kam values', () => {
  it('reads the status names, ignoring case', () => {
    expect(readStatus(' wip ')).toBe('WIP');
    expect(readStatus('Delivered')).toBe('DELIVERED');
    expect(readStatus('Canceled')).toBe('CANCELLED');
    expect(readStatus('Done')).toBeNull();
  });

  it('reads month-first dates, takes a number above 12 as the day, and rejects impossible dates', () => {
    expect(readDate('26/11/2026')?.toISOString()).toBe('2026-11-26T00:00:00.000Z');
    expect(readDate('2026-11-26')?.toISOString()).toBe('2026-11-26T00:00:00.000Z');
    expect(readDate('11/26/2026')?.toISOString()).toBe('2026-11-26T00:00:00.000Z');
    expect(readDate('5/1/2026')?.toISOString()).toBe('2026-05-01T00:00:00.000Z');
    expect(readDate('5-1-26')?.toISOString()).toBe('2026-05-01T00:00:00.000Z');
    expect(readDate('26 Nov 2026')?.toISOString()).toBe('2026-11-26T00:00:00.000Z');
    expect(readDate('26-Nov-2026')?.toISOString()).toBe('2026-11-26T00:00:00.000Z');
    expect(readDate('5-Nov-2026')?.toISOString()).toBe('2026-11-05T00:00:00.000Z');
    expect(readDate('31/02/2026')).toBeNull();
    expect(readDate('soon')).toBeNull();
  });

  it('reads deadlines as Dhaka time and stores a UTC instant', () => {
    expect(readDhakaDateTime('26/11/2026 18:30')?.toISOString()).toBe('2026-11-26T12:30:00.000Z');
    expect(readDhakaDateTime('26/11/2026 06:30 PM')?.toISOString()).toBe('2026-11-26T12:30:00.000Z');
    expect(readDhakaDateTime('26/11/2026 12:00 AM')?.toISOString()).toBe('2026-11-25T18:00:00.000Z');
    expect(readDhakaDateTime('26/11/2026')?.toISOString()).toBe('2026-11-25T18:00:00.000Z');
    expect(readDhakaDateTime('11/26/2026')?.toISOString()).toBe('2026-11-25T18:00:00.000Z');
    expect(readDhakaDateTime('11/26/2026 18:30:00')?.toISOString()).toBe('2026-11-26T12:30:00.000Z');
    expect(readDhakaDateTime('9 November 2026 at 9:30 AM')?.toISOString()).toBe('2026-11-09T03:30:00.000Z');
    expect(readDhakaDateTime('26 November 2026 at 06:30:00 PM')?.toISOString()).toBe('2026-11-26T12:30:00.000Z');
    expect(readDhakaDateTime('5 September 2026 at 12:15:00 AM')?.toISOString()).toBe('2026-09-04T18:15:00.000Z');
    expect(readDhakaDateTime('26/11/2026 18:30:00')?.toISOString()).toBe('2026-11-26T12:30:00.000Z');
    expect(readDhakaDateTime('26/11/2026 25:00')).toBeNull();
    expect(readDhakaDateTime('tomorrow')).toBeNull();
  });

  it('reads amounts into cents', () => {
    expect(readCents('$1,250.50')).toBe(125050n);
    expect(readCents('USD 40')).toBe(4000n);
    expect(readCents('0.5')).toBe(50n);
    expect(readCents('-5')).toBeNull();
    expect(readCents('abc')).toBeNull();
    expect(readCents('')).toBeNull();
  });
});
