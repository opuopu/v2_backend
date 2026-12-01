// ADR 0051: tests that mock the job queue run the realtime fan-out job inline, so a request's live
// event and push still reach the realtime and push mocks. Other queued jobs are ignored.
export const enqueueInline = async (name: string, data: unknown): Promise<void> => {
  if (name !== 'realtimeFanout') return;
  const { runFanout } = await import('../../src/modules/Notification/notification.fanout');
  await runFanout(data as Parameters<typeof runFanout>[0]);
};
