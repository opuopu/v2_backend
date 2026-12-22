import config from '../config';

// Centrifugo's HTTP API behind one small adapter. Callers publish only after their database
// transaction has committed. A failed push never fails the request: the database is the source
// of truth and clients catch up from it.

export const personalChannel = (userId: string): string => `personal:${userId}`;

const post = async (path: string, body: unknown, timeoutMs?: number): Promise<Record<string, unknown>> => {
  const res = await fetch(`${config.centrifugo_api_url}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': config.centrifugo_api_key },
    body: JSON.stringify(body),
    ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });
  if (!res.ok) throw new Error(`Centrifugo ${path} answered ${res.status}`);
  const json = (await res.json().catch(() => ({}))) as { error?: { message?: string }; result?: Record<string, unknown> };
  if (json.error) throw new Error(`Centrifugo ${path} error: ${json.error.message ?? 'unknown'}`);
  return json.result ?? {};
};

/** Sends one event to the personal channels of the given users, in one call. Throws on failure (or after `timeoutMs`). */
export const broadcastStrict = async (userIds: string[], event: unknown, timeoutMs?: number): Promise<void> => {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return;
  await post('/api/broadcast', { channels: unique.map(personalChannel), data: event }, timeoutMs);
};

/** Like broadcastStrict, but a failure is only logged. Used where the database is the source of truth. */
export const broadcast = async (userIds: string[], event: unknown): Promise<void> => {
  try {
    await broadcastStrict(userIds, event);
  } catch (err) {
    console.warn('Realtime broadcast failed', (err as Error).message);
  }
};

/** Closes every realtime connection of a user, for example after a block. */
export const disconnect = async (userId: string): Promise<void> => {
  try {
    await post('/api/disconnect', { user: userId });
  } catch (err) {
    console.warn('Realtime disconnect failed', (err as Error).message);
  }
};

/** Commands per /api/batch call; a 40-person event is one call. */
export const PRESENCE_BATCH = 500;

type BatchReply = { presence_stats?: { num_clients?: number }; error?: { message?: string } };

/**
 * ADR 0051: which of these users have at least one open connection, in one Centrifugo `/api/batch` call
 * (`presence_stats` per personal channel, run in parallel by Centrifugo) instead of one call per user.
 * A failed lookup, or a failed command, reports that person as not online (so they still get a push).
 */
export const onlineUsers = async (userIds: string[]): Promise<string[]> => {
  const unique = [...new Set(userIds)];
  const online: string[] = [];
  try {
    for (let i = 0; i < unique.length; i += PRESENCE_BATCH) {
      const chunk = unique.slice(i, i + PRESENCE_BATCH);
      const res = await fetch(`${config.centrifugo_api_url}/api/batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': config.centrifugo_api_key },
        body: JSON.stringify({ commands: chunk.map((id) => ({ presence_stats: { channel: personalChannel(id) } })), parallel: true }),
      });
      if (!res.ok) throw new Error(`Centrifugo /api/batch answered ${res.status}`);
      const replies = (((await res.json().catch(() => ({}))) as { replies?: BatchReply[] }).replies ?? []);
      chunk.forEach((id, k) => {
        if (Number(replies[k]?.presence_stats?.num_clients ?? 0) > 0) online.push(id);
      });
    }
    return online;
  } catch (err) {
    console.warn('Realtime presence failed', (err as Error).message);
    return online;
  }
};
