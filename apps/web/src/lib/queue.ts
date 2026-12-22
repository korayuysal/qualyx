import { PgBoss } from 'pg-boss';
import { eq } from 'drizzle-orm';
import { enqueueRunJob, pgSslConfig, pgDirectConnectionString, QUEUE_SCHEMA, schema, type RunScenarioJobData } from '@qualyx/core';
import { db } from '@/lib/db';

let bossPromise: Promise<PgBoss> | null = null;

export function getBoss(): Promise<PgBoss> {
  if (!bossPromise) {
    bossPromise = (async () => {
      const boss = new PgBoss({
        connectionString: pgDirectConnectionString(),
        schema: QUEUE_SCHEMA,
        ssl: pgSslConfig(),
      });
      // Without a listener, a lost database connection would end the web process.
      boss.on('error', (err) => console.error('[pg-boss error]', err));
      await boss.start();
      return boss;
    })();
  }
  return bossPromise;
}

/** Enqueue a run; if that fails, mark the run failed so it does not stay "running", then rethrow. */
export async function enqueueRun(job: RunScenarioJobData): Promise<void> {
  try {
    await enqueueRunJob(await getBoss(), job);
  } catch (err) {
    await db
      .update(schema.runs)
      .set({
        status: 'failed',
        completedAt: new Date(),
        resultJson: { error: err instanceof Error ? err.message : 'Queue dispatch failed' },
      })
      .where(eq(schema.runs.id, job.runId));
    throw err;
  }
}

export { JOB_RUN_SCENARIO } from '@qualyx/core';
