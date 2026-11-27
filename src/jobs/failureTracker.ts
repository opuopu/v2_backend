import type { AlertHook } from './alert';

export const ALERT_AFTER_FAILURES = 3;

/**
 * Wraps a job handler. Counts failures in a row per job, calls the alert hook on the third,
 * and resets the count on a success. The error is rethrown so the queue records the failure.
 */
export const withFailureTracking = (name: string, handler: () => Promise<void>, hook: AlertHook) => {
  let failures = 0;
  return async (): Promise<void> => {
    try {
      await handler();
      failures = 0;
    } catch (err) {
      failures += 1;
      if (failures === ALERT_AFTER_FAILURES) {
        try {
          await hook.jobFailedRepeatedly(name, failures, err);
        } catch {
          // An alert that fails must not hide the job's own error.
        }
      }
      throw err;
    }
  };
};
