import { PgBoss } from 'pg-boss';
import { z } from 'zod';
import { pgSslConfig, pgDirectConnectionString, QUEUE_SCHEMA } from '@qualyx/core';

export { JOB_RUN_SCENARIO, JOB_SCHEDULE_TICK } from '@qualyx/core';

export const RunScenarioJobSchema = z.object({
  runId: z.string().uuid(),
  scenarioId: z.string().uuid(),
  callbackUrl: z.string().url().optional(),
  callbackSecret: z.string().optional(),
  externalRef: z.string().optional(),
  notificationChannelIds: z.array(z.string().uuid()).optional(),
});

export type RunScenarioJob = z.infer<typeof RunScenarioJobSchema>;

/** For the worker's own periodic jobs: no retries (the next one comes anyway), and a day of history. */
export const PERIODIC_QUEUE_OPTIONS = {
  retryLimit: 0,
  expireInSeconds: 30 * 60,
  deleteAfterSeconds: 24 * 60 * 60,
};

/** Create a periodic job's queue, and bring an existing one to the current options. */
export async function ensurePeriodicQueue(boss: PgBoss, name: string): Promise<void> {
  await boss.createQueue(name, PERIODIC_QUEUE_OPTIONS);
  await boss.updateQueue(name, PERIODIC_QUEUE_OPTIONS);
}

export function createBoss(): PgBoss {
  return new PgBoss({
    connectionString: pgDirectConnectionString(),
    schema: QUEUE_SCHEMA,
    ssl: pgSslConfig(),
  });
}
