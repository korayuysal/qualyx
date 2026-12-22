/** pg-boss 11+ cannot migrate version 10's tables (schema "pgboss"), so it has its own; the old one is unused. */
export const QUEUE_SCHEMA = 'pgboss_v12';
export const JOB_RUN_SCENARIO = 'run-scenario';
/** The worker's per-minute job: due schedules and the stuck-run watchdog. */
export const JOB_SCHEDULE_TICK = 'qualyx-schedule-tick';

/** A run whose job is missing this long after it was created (or requeued) is requeued once, then failed. */
export const RUN_START_TIMEOUT_MS = 5 * 60_000;
/** Longest a run may wait to start, and longest it may run once started. */
export const RUN_MAX_DURATION_MS = 60 * 60_000;

/**
 * No automatic retries: a retried job would run the same run twice. Jobs expire a minute after the
 * worker's own deadline, so a job whose worker died is failed by pg-boss and then by the watchdog.
 */
export const RUN_QUEUE_OPTIONS = {
  retryLimit: 0,
  expireInSeconds: RUN_MAX_DURATION_MS / 1000 + 60,
};

export interface RunScenarioJobData {
  runId: string;
  scenarioId: string;
  callbackUrl?: string;
  callbackSecret?: string;
  externalRef?: string;
  notificationChannelIds?: string[];
}

/** The part of a PgBoss instance needed to enqueue a run. */
export interface RunQueueSender {
  createQueue(name: string, options?: object): Promise<void>;
  send(name: string, data: object, options: object): Promise<string | null>;
}

/**
 * Enqueue a run job. The queue is created first, so a run is never sent to one that does not exist
 * (a no-op when it exists) and a null id is an error.
 */
export async function enqueueRunJob(
  boss: RunQueueSender,
  job: RunScenarioJobData,
  options: { singletonKey?: string } = {},
): Promise<string> {
  await boss.createQueue(JOB_RUN_SCENARIO, RUN_QUEUE_OPTIONS);
  // Options on the job too: an existing queue keeps its old settings until the worker updates it.
  const id = await boss.send(JOB_RUN_SCENARIO, job, { ...RUN_QUEUE_OPTIONS, ...options, id: job.runId });
  if (!id) {
    throw new Error(`Run ${job.runId} was not queued`);
  }
  return id;
}
