/** Called when a job has failed three times in a row. */
export interface AlertHook {
  jobFailedRepeatedly(jobName: string, failures: number, error: unknown): void | Promise<void>;
}

export const consoleAlertHook: AlertHook = {
  jobFailedRepeatedly(jobName, failures, error) {
    console.error(`Job ${jobName} failed ${failures} times in a row`, error);
  },
};
