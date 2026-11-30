import config from '../config';

// ADR 0049: accounts made by the test-data script (users.isTest) skip the "set a new password" step.
// Never in production, unless ALLOW_TEST_ACCOUNTS=true. Read at call time so the setting is never cached.

export const testAccountExemptionOn = (): boolean => config.NODE_ENV !== 'production' || config.allow_test_accounts;

/** Whether this person must replace a temporary password before doing anything else. */
export const mustChangePasswordNow = (user: { mustChangePassword: boolean; isTest?: boolean | null }): boolean =>
  user.mustChangePassword === true && !(user.isTest === true && testAccountExemptionOn());
