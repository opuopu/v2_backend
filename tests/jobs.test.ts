import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withFailureTracking } from '../src/jobs/failureTracker';
import { clearJobs, getJobs, registerJob } from '../src/jobs/registry';
import { startJobs, type JobQueue } from '../src/jobs/runner';

const fakeQueue = () => {
  const calls = { queues: [] as any[], schedules: [] as any[], works: [] as string[] };
  const queue: JobQueue = {
    createQueue: async (name, options) => void calls.queues.push([name, options]),
    schedule: async (name, cron, data, options) => void calls.schedules.push([name, cron, data, options]),
    work: async (name) => (calls.works.push(name), 'id'),
  };
  return { queue, calls };
};

const boom = async () => {
  throw new Error('boom');
};

beforeEach(() => clearJobs());

describe('job registry and scheduling', () => {
  it('schedules a job with its cron and the Asia/Dhaka zone by default', async () => {
    registerJob({ name: 'reset', cron: '0 6 * * *', handler: async () => {} });
    const { queue, calls } = fakeQueue();
    await startJobs(queue, getJobs(), { jobFailedRepeatedly: vi.fn() });
    expect(calls.schedules).toEqual([['reset', '0 6 * * *', null, { tz: 'Asia/Dhaka' }]]);
    expect(calls.works).toEqual(['reset']);
  });

  it('marks a singleton job so two runs never overlap', async () => {
    registerJob({ name: 'sync', cron: '*/2 * * * *', singleton: true, handler: async () => {} });
    registerJob({ name: 'plain', cron: '0 0 * * *', handler: async () => {} });
    const { queue, calls } = fakeQueue();
    await startJobs(queue, getJobs(), { jobFailedRepeatedly: vi.fn() });
    expect(calls.queues).toEqual([
      ['sync', { policy: 'singleton' }],
      ['plain', { policy: 'standard' }],
    ]);
  });

  it('refuses a duplicate job name', () => {
    registerJob({ name: 'a', cron: '* * * * *', handler: async () => {} });
    expect(() => registerJob({ name: 'a', cron: '* * * * *', handler: async () => {} })).toThrow();
  });
});

describe('failure tracking', () => {
  it('calls the alert hook on the third failure in a row, not before', async () => {
    const hook = { jobFailedRepeatedly: vi.fn() };
    const run = withFailureTracking('j', boom, hook);
    await expect(run()).rejects.toThrow('boom');
    await expect(run()).rejects.toThrow('boom');
    expect(hook.jobFailedRepeatedly).not.toHaveBeenCalled();
    await expect(run()).rejects.toThrow('boom');
    expect(hook.jobFailedRepeatedly).toHaveBeenCalledTimes(1);
    expect(hook.jobFailedRepeatedly.mock.calls[0].slice(0, 2)).toEqual(['j', 3]);
  });

  it('a success resets the count', async () => {
    const hook = { jobFailedRepeatedly: vi.fn() };
    let fail = true;
    const run = withFailureTracking(
      'j',
      async () => {
        if (fail) throw new Error('x');
      },
      hook,
    );
    await expect(run()).rejects.toThrow();
    await expect(run()).rejects.toThrow();
    fail = false;
    await run();
    fail = true;
    await expect(run()).rejects.toThrow();
    await expect(run()).rejects.toThrow();
    expect(hook.jobFailedRepeatedly).not.toHaveBeenCalled();
  });

  it('a failing alert hook does not hide the job error', async () => {
    const hook = { jobFailedRepeatedly: vi.fn().mockRejectedValue(new Error('alert down')) };
    const run = withFailureTracking('j', boom, hook);
    await run().catch(() => {});
    await run().catch(() => {});
    await expect(run()).rejects.toThrow('boom');
  });
});
