import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';

// ADR 0052 (T-238): with CHAT_ENABLED off, chat routes are gone except the live-connection token, the worker
// registers no chat jobs, and no project group or group line is written. With it on, everything is back.

const load = async (enabled: boolean) => {
  vi.resetModules();
  process.env.CHAT_ENABLED = enabled ? 'true' : 'false';
  const { default: app } = await import('../../src/app');
  await import('../../src/modules/Message/message.job');
  const { getJobs } = await import('../../src/jobs/registry');
  const { postSystemMessage } = await import('../../src/modules/Message/systemMessage');
  const { syncProjectGroup } = await import('../../src/modules/Conversation/projectGroup');
  return { app, jobNames: getJobs().map((j) => j.name), postSystemMessage, syncProjectGroup };
};

afterAll(() => {
  process.env.CHAT_ENABLED = 'true';
  vi.resetModules();
});

describe('chat off', () => {
  it('mounts only GET /chat/token; every other chat route is a 404', async () => {
    const { app } = await load(false);
    // Mounted and guarded: no login gives 401, not 404.
    expect((await request(app).get('/api/v1/chat/token')).status).toBe(401);
    for (const [method, path] of [
      ['get', '/api/v1/chat/unread'],
      ['post', '/api/v1/chat/seen'],
      ['get', '/api/v1/chat/search'],
      ['get', '/api/v1/conversations'],
      ['post', '/api/v1/conversations/00000000-0000-0000-0000-000000000000/messages'],
      ['post', '/api/v1/messages/1/react'],
    ] as const) {
      expect((await request(app)[method](path)).status, `${method} ${path}`).toBe(404);
    }
  });

  it('registers no chat jobs', async () => {
    const { jobNames } = await load(false);
    expect(jobNames).not.toContain('chatCleanup');
    expect(jobNames).not.toContain('projectGroupReconcile');
  });

  it('writes no project group and no group line', async () => {
    const { postSystemMessage, syncProjectGroup } = await load(false);
    expect(await syncProjectGroup('00000000-0000-0000-0000-000000000000')).toBeNull();
    expect(await postSystemMessage({ conversationId: 'c', senderId: 's', clientId: 'x', body: 'hello', type: 'TEXT' })).toEqual({ posted: false });
  });
});

describe('chat on', () => {
  it('mounts the chat routes and registers the chat jobs again', async () => {
    const { app, jobNames } = await load(true);
    expect((await request(app).get('/api/v1/chat/unread')).status).toBe(401);
    expect((await request(app).get('/api/v1/conversations')).status).toBe(401);
    expect(jobNames).toEqual(expect.arrayContaining(['chatCleanup', 'projectGroupReconcile']));
  });
});
