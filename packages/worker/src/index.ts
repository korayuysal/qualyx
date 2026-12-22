import { createBoss, JOB_RUN_SCENARIO, JOB_SCHEDULE_TICK } from './queue.js';
import { handleRunScenario, reportStoppedRun } from './handler.js';
import { ensureScheduleTick, handleScheduleTick } from './schedules.js';
import { checkStuckRuns, ensureRunQueue } from './watchdog.js';
import { ensureAuditRetention, handleAuditRetention, JOB_AUDIT_RETENTION } from './audit-retention.js';
import { isWorkerHealthy, startHeartbeat } from './heartbeat.js';
import { sql } from 'drizzle-orm';
import { getDb } from '@qualyx/core';

async function main() {
  const boss = createBoss();

  boss.on('error', (error: Error) => {
    console.error('[pg-boss error]', error);
  });

  await boss.start();
  console.log('Qualyx worker started, listening for jobs...');
  let lastTickAt = Date.now();

  // Every queue exists before its worker starts: pg-boss 12 reports an error for a missing one.
  await ensureRunQueue(boss);
  await ensureScheduleTick(boss);
  await ensureAuditRetention(boss);
  await boss.work(JOB_RUN_SCENARIO, { batchSize: 1 }, handleRunScenario);

  await boss.work<object>(
    JOB_SCHEDULE_TICK,
    { batchSize: 1 },
    async (jobs) => {
      lastTickAt = Date.now();
      // A schedule error must not stop the watchdog, or the other way round.
      const [ticked, checked] = await Promise.allSettled([
        handleScheduleTick(boss, jobs),
        checkStuckRuns(boss, reportStoppedRun),
      ]);
      for (const r of [ticked, checked]) {
        if (r.status === 'rejected') console.error('[tick] error:', r.reason);
      }
    },
  );
  console.log(`Schedule tick registered (${JOB_SCHEDULE_TICK}).`);

  await boss.work<object>(JOB_AUDIT_RETENTION, { batchSize: 1 }, () => handleAuditRetention());

  let stopHeartbeat = () => {};
  if (process.env.HEARTBEAT_URL) {
    stopHeartbeat = startHeartbeat({
      url: process.env.HEARTBEAT_URL,
      isHealthy: () => isWorkerHealthy(() => getDb().execute(sql`select 1`), lastTickAt),
    });
    console.log('Heartbeat on: pinging HEARTBEAT_URL every minute while healthy.');
  }

  // Graceful shutdown
  const shutdown = async () => {
    console.log('Shutting down worker...');
    stopHeartbeat();
    await boss.stop({ graceful: true, timeout: 30000 });
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error('Worker failed to start:', err);
  process.exit(1);
});
