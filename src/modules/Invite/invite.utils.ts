import crypto from 'crypto';
import config from '../../config';
import type { MailMessage } from '../../lib/mailer';

export const INVITE_TTL_MS = 48 * 60 * 60 * 1000;

/** 32 random bytes, sent to the invitee only. */
export const generateToken = (): string => crypto.randomBytes(32).toString('base64url');

/** The only form of the token that is stored. */
export const hashToken = (token: string): string => crypto.createHash('sha256').update(token).digest('hex');

// The token goes in the fragment, so it is not sent to servers or kept in access logs.
export const inviteLink = (token: string): string => `${config.app_url}/accept-invite#token=${token}`;

export const inviteEmail = (to: string, fullName: string, token: string): MailMessage => {
  const link = inviteLink(token);
  return {
    to,
    subject: 'You are invited to the SAA Portal',
    text:
      `Hello ${fullName},\n\n` +
      `You have been invited to the SAA Portal. Set your password with this link:\n${link}\n\n` +
      'The link works once and expires in 48 hours.',
  };
};
