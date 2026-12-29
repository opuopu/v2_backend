import { describe, expect, it } from 'vitest';
import { createInviteBodySchema } from '../../src/modules/Invite/invite.validation';
import { addTeamMemberBodySchema } from '../../src/modules/User/user.validation';
import { emailChangeRequestBodySchema } from '../../src/modules/Auth/auth.validation';
import { isOfficialEmail, NOT_OFFICIAL_EMAIL } from '../../src/utils/officialEmail';

describe('ADR 0137 · official email only', () => {
  it('takes any company domain', () => {
    for (const e of ['rafi@saa.com', 'nadia@sparktech.agency', 'karim@sparktech.com', 'Lima@Example.co.uk', 'tanvir@mail.sparktech.agency']) expect(isOfficialEmail(e), e).toBe(true);
  });

  it('refuses free mail, its country versions and common misspellings', () => {
    for (const e of ['rafi@gmail.com', 'rafi@GMAIL.COM', 'a@yahoo.com', 'a@yahoo.co.uk', 'a@hotmail.fr', 'a@outlook.com', 'a@live.com', 'a@icloud.com', 'a@proton.me', 'a@gmaill.com', 'a@gamil.com', 'a@yaho.com'])
      expect(isOfficialEmail(e), e).toBe(false);
  });

  it('is checked on invite, on adding a member and on an email change, with a clear message', () => {
    const invite = createInviteBodySchema.safeParse({ fullName: 'Rafi', email: 'rafi@gmail.com', employeeId: '7001', unitId: crypto.randomUUID(), designationId: crypto.randomUUID() });
    expect(invite.success).toBe(false);
    expect(JSON.stringify(invite.error?.issues)).toContain(NOT_OFFICIAL_EMAIL);
    expect(addTeamMemberBodySchema.shape.email.safeParse('nadia@yahoo.com').success).toBe(false);
    expect(addTeamMemberBodySchema.shape.email.safeParse('nadia@sparktech.agency').success).toBe(true);
    expect(addTeamMemberBodySchema.shape.email.safeParse('').success).toBe(true);
    expect(emailChangeRequestBodySchema.shape.newEmail.safeParse('me@outlook.com').success).toBe(false);
    expect(emailChangeRequestBodySchema.shape.newEmail.safeParse('me@saa.com').success).toBe(true);
  });
});
