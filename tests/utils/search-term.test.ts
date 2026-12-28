import { describe, expect, it } from 'vitest';
import { searchTerm } from '../../src/utils/searchTerm';

describe('searchTerm', () => {
  it('finds the same order with or without a # in front', () => {
    for (const raw of ['FO52A6F072CC7', '#FO52A6F072CC7', ' # FO52A6F072CC7 ', '##FO52A6F072CC7']) expect(searchTerm(raw)).toBe('FO52A6F072CC7');
  });

  it('keeps a # inside the word, and gives undefined for nothing', () => {
    expect(searchTerm('client#2')).toBe('client#2');
    for (const raw of ['', '   ', '#', ' # ', null, undefined]) expect(searchTerm(raw)).toBeUndefined();
  });
});
