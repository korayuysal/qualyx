export const JOB_RUN_SCENARIO = 'run-scenario';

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
  createQueue(name: string): Promise<void>;
  send(name: string, data: object, options: object): Promise<string | null>;
}

/**
 * Enqueue a run job. pg-boss 10 drops jobs for a queue that does not exist and returns null
 * instead of failing, which left runs stuck in "running", so the queue is created first
 * (a no-op when it exists) and a null id is an error.
 */
export async function enqueueRunJob(
  boss: RunQueueSender,
  job: RunScenarioJobData,
  options: { singletonKey?: string } = {},
): Promise<string> {
  await boss.createQueue(JOB_RUN_SCENARIO);
  const id = await boss.send(JOB_RUN_SCENARIO, job, { ...options, id: job.runId });
  if (!id) {
    throw new Error(`Run ${job.runId} was not queued`);
  }
  return id;
}
