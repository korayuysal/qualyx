import type PgBoss from 'pg-boss';
import { and, eq, lt } from 'drizzle-orm';
import {
  enqueueRunJob,
  getDb,
  schema,
  JOB_RUN_SCENARIO,
  RUN_MAX_DURATION_MS,
  RUN_QUEUE_OPTIONS,
  RUN_START_TIMEOUT_MS,
} from '@qualyx/core';

export const MSG_NEVER_QUEUED =
  'The run never reached the worker: its queued job was lost, even after one retry. Start it again; if this repeats, check the worker.';
export const MSG_START_TOO_LATE = 'The run did not start within 60 minutes, so it was not run.';
export const MSG_TOO_LONG = 'The run took longer than 60 minutes and was stopped.';
export const msgWorkerLost = (state: string) =>
  `The worker stopped while handling this run (job ${state}).`;

/** Create the run queue, and bring an existing one to the current options. */
export async function ensureRunQueue(boss: PgBoss): Promise<void> {
  const options = { name: JOB_RUN_SCENARIO, ...RUN_QUEUE_OPTIONS };
  await boss.createQueue(JOB_RUN_SCENARIO, options);
  await boss.updateQueue(JOB_RUN_SCENARIO, options);
}

export type RunCheck = {
  now: number;
  createdAt: number;
  requeuedAt?: number;
  job: { state: string } | null;
};

export type RunAction =
  | { kind: 'wait' }
  | { kind: 'requeue' }
  | { kind: 'fail'; error: string; cancelJob: boolean };

/** What to do with a run that is still "running". Active jobs are bounded by the worker's own deadline. */
export function decideRunAction({ now, createdAt, requeuedAt, job }: RunCheck): RunAction {
  const waited = now - createdAt;

  if (!job) {
    if (waited > RUN_MAX_DURATION_MS) return { kind: 'fail', error: MSG_START_TOO_LATE, cancelJob: false };
    if (now - (requeuedAt ?? createdAt) <= RUN_START_TIMEOUT_MS) return { kind: 'wait' };
    if (requeuedAt) return { kind: 'fail', error: MSG_NEVER_QUEUED, cancelJob: false };
    return { kind: 'requeue' };
  }

  if (job.state === 'created' || job.state === 'retry') {
    // Waiting behind other runs is normal, but not for longer than a run may take.
    if (waited > RUN_MAX_DURATION_MS) return { kind: 'fail', error: MSG_START_TOO_LATE, cancelJob: true };
    return { kind: 'wait' };
  }

  if (job.state === 'active') return { kind: 'wait' };

  // completed / failed / cancelled while the run row still says "running": the handler died.
  return { kind: 'fail', error: msgWorkerLost(job.state), cancelJob: false };
}

/** Mark a run failed unless it already finished. Returns false if it was no longer running. */
export async function failRunIfRunning(runId: string, error: string): Promise<boolean> {
  const db = getDb();
  const [run] = await db
    .select({ resultJson: schema.runs.resultJson })
    .from(schema.runs)
    .where(eq(schema.runs.id, runId))
    .limit(1);
  const previous = run?.resultJson && typeof run.resultJson === 'object' ? run.resultJson : {};
  const updated = await db
    .update(schema.runs)
    .set({ status: 'failed', completedAt: new Date(), resultJson: { ...previous, error } })
    .where(and(eq(schema.runs.id, runId), eq(schema.runs.status, 'running')))
    .returning({ id: schema.runs.id });
  return updated.length > 0;
}

/**
 * Stop waiting for `work` after `ms`: call `onTimeout` and reject. `work` keeps going in the
 * background (it cannot be aborted) but no longer holds the worker.
 */
export async function runWithDeadline<T>(
  work: Promise<T>,
  ms: number,
  onTimeout: () => Promise<unknown>,
): Promise<T> {
  work.catch(() => {}); // a late rejection must not crash the process
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout()
        .catch(() => {})
        .finally(() => reject(new Error(`Run deadline of ${ms}ms exceeded`)));
    }, ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function readRequeuedAt(resultJson: unknown): number | undefined {
  if (!resultJson || typeof resultJson !== 'object') return undefined;
  const at = (resultJson as { _watchdog?: { requeuedAt?: unknown } })._watchdog?.requeuedAt;
  return typeof at === 'string' ? Date.parse(at) : undefined;
}

/** Requeue or fail runs that are stuck in "running". Called from the per-minute tick. */
export async function checkStuckRuns(
  boss: PgBoss,
  onRunFailed: (run: { runId: string; scenarioId: string }, error: string) => Promise<void>,
  now = new Date(),
): Promise<void> {
  const db = getDb();
  const candidates = await db
    .select({
      id: schema.runs.id,
      scenarioId: schema.runs.scenarioId,
      startedAt: schema.runs.startedAt,
      resultJson: schema.runs.resultJson,
    })
    .from(schema.runs)
    .where(
      and(
        eq(schema.runs.status, 'running'),
        lt(schema.runs.startedAt, new Date(now.getTime() - RUN_START_TIMEOUT_MS)),
      ),
    );

  for (const run of candidates) {
    try {
      const job = await boss.getJobById(JOB_RUN_SCENARIO, run.id, { includeArchive: true });
      const action = decideRunAction({
        now: now.getTime(),
        createdAt: run.startedAt.getTime(),
        requeuedAt: readRequeuedAt(run.resultJson),
        job,
      });

      if (action.kind === 'requeue') {
        if (!run.scenarioId) {
          await failRunIfRunning(run.id, MSG_NEVER_QUEUED);
          continue;
        }
        // The original job data is gone: the callback (its secret is not stored) and per-request
        // channels cannot be restored.
        await enqueueRunJob(boss, { runId: run.id, scenarioId: run.scenarioId });
        const previous = run.resultJson && typeof run.resultJson === 'object' ? run.resultJson : {};
        await db
          .update(schema.runs)
          .set({ resultJson: { ...previous, _watchdog: { requeuedAt: now.toISOString() } } })
          .where(and(eq(schema.runs.id, run.id), eq(schema.runs.status, 'running')));
        console.warn(`[watchdog] Run ${run.id} had no queued job after 5 minutes; requeued it.`);
      } else if (action.kind === 'fail') {
        if (action.cancelJob) {
          await boss.cancel(JOB_RUN_SCENARIO, run.id).catch(() => {});
        }
        if (await failRunIfRunning(run.id, action.error)) {
          console.error(`[watchdog] Run ${run.id} failed: ${action.error}`);
          if (run.scenarioId) await onRunFailed({ runId: run.id, scenarioId: run.scenarioId }, action.error);
        }
      }
    } catch (err) {
      console.error(`[watchdog] Could not check run ${run.id}:`, err instanceof Error ? err.message : err);
    }
  }
}
