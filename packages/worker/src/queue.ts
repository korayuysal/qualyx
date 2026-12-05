import PgBoss from 'pg-boss';
import { z } from 'zod';
import { pgSslConfig, pgDirectConnectionString } from '@qualyx/core';

export { JOB_RUN_SCENARIO } from '@qualyx/core';
export const JOB_SCHEDULE_TICK = 'qualyx-schedule-tick';

export const RunScenarioJobSchema = z.object({
  runId: z.string().uuid(),
  scenarioId: z.string().uuid(),
  callbackUrl: z.string().url().optional(),
  callbackSecret: z.string().optional(),
  externalRef: z.string().optional(),
  notificationChannelIds: z.array(z.string().uuid()).optional(),
});

export type RunScenarioJob = z.infer<typeof RunScenarioJobSchema>;

export function createBoss(): PgBoss {
  return new PgBoss({
    connectionString: pgDirectConnectionString(),
    schema: 'pgboss',
    archiveCompletedAfterSeconds: 86400,
    retryLimit: 0,
    expireInMinutes: 30,
    ssl: pgSslConfig(),
  });
}
