import { z } from 'zod';

const secret = z.string().trim().max(1000).optional();
const id = z.string().trim().max(64).regex(/^\d*$/, 'Use digits only').optional();

export const waSettingsBody = z.object({ accessToken: secret, appSecret: secret, phoneNumberId: id, wabaId: id }).strict();

export const waTestMessageBody = z.union([
  z.object({ raw: z.string().trim().min(1).max(40) }).strict(),
  z.object({ country: z.string().trim().length(2).optional(), number: z.string().trim().min(1).max(40) }).strict(),
]);
