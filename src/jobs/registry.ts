export const DEFAULT_TIME_ZONE = 'Asia/Dhaka';

export type JobDefinition = {
  name: string;
  /** Cron expression, read in the job's time zone. */
  cron: string;
  /** Defaults to Asia/Dhaka. */
  tz?: string;
  /** Two runs of a singleton job never overlap. */
  singleton?: boolean;
  handler: () => Promise<void>;
};

const jobs = new Map<string, JobDefinition>();

/** Later tasks call this to add their jobs. Names are unique. */
export const registerJob = (job: JobDefinition): void => {
  if (jobs.has(job.name)) throw new Error(`Job ${job.name} is already registered`);
  jobs.set(job.name, job);
};

export const getJobs = (): JobDefinition[] => [...jobs.values()];

export const clearJobs = (): void => jobs.clear();
