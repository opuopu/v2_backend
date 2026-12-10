import { describe, expect, it } from 'vitest';
import { loadFeatures } from '../../src/config/features';

// T-337: both switches are off unless the variable is "true"; anything other than true, false or empty is a typo.
describe('T-337 · loadFeatures', () => {
  it('is off by default', () => {
    expect(loadFeatures({})).toEqual({ clientUpdates: false, ai: false, dailyLog: false });
    expect(loadFeatures({ FEATURE_CLIENT_UPDATES: '', FEATURE_AI: 'false' })).toEqual({ clientUpdates: false, ai: false, dailyLog: false });
  });

  it('turns each switch on with "true" only', () => {
    expect(loadFeatures({ FEATURE_CLIENT_UPDATES: 'true' })).toEqual({ clientUpdates: true, ai: false, dailyLog: false });
    expect(loadFeatures({ FEATURE_AI: ' TRUE ' })).toEqual({ clientUpdates: false, ai: true, dailyLog: false });
  });

  it('refuses a value that is not true, false or empty', () => {
    expect(() => loadFeatures({ FEATURE_AI: 'yes' })).toThrow(/FEATURE_AI/);
  });
});
