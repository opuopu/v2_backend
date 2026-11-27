import jwt from 'jsonwebtoken';
import config from '../../config';
import { personalChannel } from '../../lib/realtime';

export const CHAT_TOKEN_TTL_SECONDS = 15 * 60;

/** A connection token that names only the caller's own channel. The browser never picks one. */
export const issueChatToken = (userId: string): string =>
  jwt.sign({ sub: userId, channels: [personalChannel(userId)] }, config.centrifugo_token_secret, {
    algorithm: 'HS256',
    expiresIn: CHAT_TOKEN_TTL_SECONDS,
  });
