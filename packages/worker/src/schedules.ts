import type { Job, PgBoss } from 'pg-boss';
import { CronExpressionParser } from 'cron-parser';
import { and, eq, isNull, lte, or } from 'drizzle-orm';
import { checkRunLimits, enqueueRunJob, getDb, recordAudit, schema } from '@qualyx/core';
import { ensurePeriodicQueue, JOB_SCHEDULE_TICK } from './queue.js';

const TICK_CRON = '* * * * *';

function computeNextRunAt(cronExpression: string, from: Date = new Date()): Date {
  const interval = CronExpressionParser.parse(cronExpression, { currentDate: from });
  return interval.next().toDate();
}

export async function ensureScheduleTick(boss: PgBoss): Promise<void> {
  await ensurePeriodicQueue(boss, JOB_SCHEDULE_TICK);
  await boss.schedule(JOB_SCHEDULE_TICK, TICK_CRON);
}

export async function handleScheduleTick(
  boss: PgBoss,
  jobs: Job<object>[],
): Promise<void> {
  if (jobs.length === 0) return;

  const db = getDb();
  const now = new Date();
  const slotKey = Math.floor(now.getTime() / 60_000);

  const dueSchedules = await db
    .select({
      id: schema.schedules.id,
      workspaceId: schema.schedules.workspaceId,
      scenarioId: schema.schedules.scenarioId,
      cronExpression: schema.schedules.cronExpression,
      lastRunAt: schema.schedules.lastRunAt,
      nextRunAt: schema.schedules.nextRunAt,
      notificationChannelIds: schema.schedules.notificationChannelIds,
    })
    .from(schema.schedules)
    .where(
      and(
        eq(schema.schedules.enabled, true),
        or(
          isNull(schema.schedules.nextRunAt),
          lte(schema.schedules.nextRunAt, now),
        ),
      ),
    );

  if (dueSchedules.length === 0) return;

  for (const schedule of dueSchedules) {
    let claimedSchedule = false;
    try {
      const nextRunAt = computeNextRunAt(schedule.cronExpression, now);

      // Atomically claim the due schedule slot so concurrent workers cannot double-enqueue
      const claimed = await db
        .update(schema.schedules)
        .set({ lastRunAt: now, nextRunAt, updatedAt: now })
        .where(
          and(
            eq(schema.schedules.id, schedule.id),
            eq(schema.schedules.enabled, true),
            or(
              isNull(schema.schedules.nextRunAt),
              lte(schema.schedules.nextRunAt, now),
            ),
          ),
        )
        .returning({ id: schema.schedules.id });

      if (claimed.length === 0) {
        continue;
      }
      claimedSchedule = true;

      const outcome = await db.transaction(async (tx) => {
        const refusal = await checkRunLimits(tx, schedule.workspaceId, now);
        if (refusal) {
          // The slot is skipped, not retried: retrying every minute would only hit the same limit again.
          await recordAudit(tx, { type: 'schedule' }, {
            workspaceId: schedule.workspaceId,
            action: 'schedule.skip',
            targetType: 'schedule',
            targetId: schedule.id,
            metadata: { reason: refusal.code, message: refusal.message },
          });
          return { refusal };
        }
        const [inserted] = await tx
          .insert(schema.runs)
          .values({
            workspaceId: schedule.workspaceId,
            scenarioId: schedule.scenarioId,
            status: 'running',
            triggeredBy: 'schedule',
          })
          .returning({ id: schema.runs.id });
        return { run: inserted };
      });
      const { run, refusal } = outcome;
      if (!run) {
        console.warn(`[tick] Skipped schedule ${schedule.id}: ${refusal?.message}`);
        continue;
      }

      try {
        await enqueueRunJob(
          boss,
          {
            runId: run.id,
            scenarioId: schedule.scenarioId,
            notificationChannelIds:
              Array.isArray(schedule.notificationChannelIds) && schedule.notificationChannelIds.length > 0
                ? schedule.notificationChannelIds
                : undefined,
          },
          { singletonKey: `schedule:${schedule.id}:${slotKey}` },
        );
      } catch (enqueueErr) {
        // Mark the run failed AND restore schedule claim so next tick retries without dropping the scheduled run
        await db
          .update(schema.runs)
          .set({
            status: 'failed',
            completedAt: new Date(),
            resultJson: {
              error: enqueueErr instanceof Error ? enqueueErr.message : 'Failed to enqueue scheduled job',
            },
          })
          .where(eq(schema.runs.id, run.id));
        throw enqueueErr;
      }

      console.log(
        `[tick] Enqueued run ${run.id} for schedule ${schedule.id} (next: ${nextRunAt.toISOString()})`,
      );
    } catch (error) {
      if (claimedSchedule) {
        // Roll back claim to previous nextRunAt so a transient failure never silently skips a daily/weekly schedule
        await db
          .update(schema.schedules)
          .set({ lastRunAt: schedule.lastRunAt, nextRunAt: schedule.nextRunAt, updatedAt: new Date() })
          .where(eq(schema.schedules.id, schedule.id))
          .catch(() => {});
      }
      const message = error instanceof Error ? error.message : 'Unknown error';
      console.error(`[tick] Failed to dispatch schedule ${schedule.id}:`, message);
    }
  }
}
