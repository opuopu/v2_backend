import config from '../config';

// Centrifugo's HTTP API behind one small adapter. Callers publish only after their database
// transaction has committed. A failed push never fails the request: the database is the source
// of truth and clients catch up from it.

export const personalChannel = (userId: string): string => `personal:${userId}`;

const post = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
  const res = await fetch(`${config.centrifugo_api_url}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': config.centrifugo_api_key },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Centrifugo ${path} answered ${res.status}`);
  const json = (await res.json().catch(() => ({}))) as { error?: { message?: string }; result?: Record<string, unknown> };
  if (json.error) throw new Error(`Centrifugo ${path} error: ${json.error.message ?? 'unknown'}`);
  return json.result ?? {};
};

/** Sends one event to the personal channels of the given users, in one call. Throws on failure. */
export const broadcastStrict = async (userIds: string[], event: unknown): Promise<void> => {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return;
  await post('/api/broadcast', { channels: unique.map(personalChannel), data: event });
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

/** Which of these users have at least one open connection. A failed lookup reports nobody online. */
export const onlineUsers = async (userIds: string[]): Promise<string[]> => {
  const unique = [...new Set(userIds)];
  try {
    const stats = await Promise.all(unique.map((id) => post('/api/presence_stats', { channel: personalChannel(id) })));
    return unique.filter((_, i) => Number(stats[i].num_clients ?? 0) > 0);
  } catch (err) {
    console.warn('Realtime presence failed', (err as Error).message);
    return [];
  }
};
