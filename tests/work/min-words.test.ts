import { describe, expect, it } from 'vitest';
import { postBodySchema, TOO_SHORT, wordCount } from '../../src/modules/Work/work.validation';

// 2026-12-14 client rule: a written message needs at least 2 words; files-only posts keep an empty body.
describe('message minimum 2 words', () => {
  it('counts words across spaces and new lines', () => {
    expect(wordCount('  ok  ')).toBe(1);
    expect(wordCount('ok\nthanks')).toBe(2);
  });
  it('refuses one word, allows two words and an empty body', () => {
    const one = postBodySchema.safeParse({ kind: 'WORK_UPDATE', body: 'ok' });
    expect(one.success).toBe(false);
    if (!one.success) expect(one.error.issues[0].message).toBe(TOO_SHORT);
    expect(postBodySchema.safeParse({ kind: 'WORK_UPDATE', body: 'all done' }).success).toBe(true);
    expect(postBodySchema.safeParse({ kind: 'WORK_UPDATE', body: '' }).success).toBe(true);
  });
});
