import { describe, expect, it } from 'vitest';
import { postBodySchema, TOO_SHORT, wordCount } from '../../src/modules/Work/work.validation';

// 2027-01-02 client rule: a written message needs at least 1 word (was 2); files-only posts keep an empty body.
describe('message minimum 1 word', () => {
  it('counts words across spaces and new lines', () => {
    expect(wordCount('  ok  ')).toBe(1);
    expect(wordCount('ok\nthanks')).toBe(2);
  });
  it('allows one word, two words and an empty body', () => {
    expect(TOO_SHORT).toBe('Write at least 1 word');
    expect(postBodySchema.safeParse({ kind: 'WORK_UPDATE', body: 'ok' }).success).toBe(true);
    expect(postBodySchema.safeParse({ kind: 'WORK_UPDATE', body: 'all done' }).success).toBe(true);
    expect(postBodySchema.safeParse({ kind: 'WORK_UPDATE', body: '' }).success).toBe(true);
  });
});
