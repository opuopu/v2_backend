import { describe, expect, it } from 'vitest';
import { ADD_COUNTRY_CODE, checkDcNumber, fromWaId, maskNumber, parseDcPhone } from '../../src/modules/DirectClient/dc.phone';

describe('ADR 0140 §4: phone numbers', () => {
  it('uses Bangladesh when no country is picked', () => {
    expect(parseDcPhone({ number: '01712345678' })).toEqual({ valid: true, e164: '+8801712345678', country: 'BD', countryName: 'Bangladesh' });
  });

  it('parses a national number for the picked country', () => {
    expect(parseDcPhone({ country: 'us', number: '(202) 555-0143' })).toMatchObject({ valid: true, e164: '+12025550143', country: 'US' });
  });

  it('accepts a landline', () => {
    expect(parseDcPhone({ raw: '+44 20 7183 8750' })).toMatchObject({ valid: true, e164: '+442071838750', country: 'GB' });
  });

  it.each(['+44 7400 123456', '00447400123456'])('a paste of %s picks the country by itself', (raw) => {
    expect(parseDcPhone({ raw })).toMatchObject({ valid: true, e164: '+447400123456', country: 'GB' });
    // The picked country is ignored when the number carries its own code.
    expect(parseDcPhone({ country: 'BD', number: raw })).toMatchObject({ valid: true, e164: '+447400123456', country: 'GB' });
  });

  it.each(['+44 7700 900123', '00447700900123'])('a paste of %s is read as a UK number and refused as unallocated', (raw) => {
    expect(parseDcPhone({ raw })).toEqual({
      valid: false,
      e164: null,
      country: 'GB',
      countryName: 'United Kingdom',
      error: 'This is not a valid number for United Kingdom',
    });
  });

  it('asks for the country code when a paste has none', () => {
    expect(parseDcPhone({ raw: '7700900123' })).toMatchObject({ valid: false, error: ADD_COUNTRY_CODE });
    expect(parseDcPhone({ raw: '+999123' })).toMatchObject({ valid: false, error: ADD_COUNTRY_CODE });
    expect(parseDcPhone({ raw: '   ' })).toMatchObject({ valid: false, error: ADD_COUNTRY_CODE });
  });

  it('refuses a number that is not valid for the country', () => {
    expect(parseDcPhone({ country: 'BD', number: '12345' })).toMatchObject({ valid: false, error: 'This is not a valid number for Bangladesh' });
    expect(parseDcPhone({ country: 'BD', number: 'abc' })).toMatchObject({ valid: false, error: 'This is not a valid number for Bangladesh' });
  });

  it('reads a WhatsApp sender id', () => {
    expect(fromWaId('8801712345678')).toEqual({ e164: '+8801712345678', country: 'BD' });
    expect(fromWaId('')).toBeNull();
  });

  it('masks the middle of the number', () => {
    expect(maskNumber('+14155552201')).toBe('+1 415 •••• 2201');
    expect(maskNumber('+8801712345678')).toBe('+880 171 •••• 5678');
    expect(maskNumber(null)).toBeNull();
  });

  describe('duplicates', () => {
    const db = (row: { id: string; name: string; projectName: string | null } | null) => ({
      directClient: { findUnique: async () => row },
    });
    const taken = { id: 'c1', name: 'Hannah Whitfield', projectName: 'Bakery website refresh' };

    it('names the client for roles that may see names', async () => {
      const r = await checkDcNumber(db(taken) as never, { maySeeNames: true }, { number: '01712345678' });
      expect(r).toMatchObject({ valid: false, error: 'This number already belongs to Hannah Whitfield', duplicate: { clientId: 'c1', label: 'Hannah Whitfield' } });
    });

    it('gives the project name to everyone else', async () => {
      const r = await checkDcNumber(db(taken) as never, { maySeeNames: false }, { number: '01712345678' });
      expect(r.error).toBe('This number already belongs to Bakery website refresh');
      expect(JSON.stringify(r)).not.toContain('Hannah');
    });

    it('lets the client being edited keep its own number', async () => {
      expect(await checkDcNumber(db(taken) as never, { maySeeNames: true }, { number: '01712345678' }, 'c1')).toMatchObject({ valid: true, e164: '+8801712345678' });
    });
  });
});
