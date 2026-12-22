import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import type { PgBoss } from 'pg-boss';
import { schema, JOB_RUN_SCENARIO, DEFAULT_WORKSPACE_ID } from '@qualyx/core';

// The watchdog reads and writes through @qualyx/core's getDb(): point it at a throwaway Postgres.
let testDb: ReturnType<typeof drizzle<typeof schema>>;
vi.mock('@qualyx/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qualyx/core')>()),
  getDb: () => testDb,
}));

const { checkStuckRuns, failRunIfRunning, MSG_NEVER_QUEUED, MSG_START_TOO_LATE, msgWorkerLost } = await import(
  '../watchdog.js'
);

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../core/drizzle');
const MIN = 60_000;
const NOW = new Date('2026-12-06T12:00:00Z');

async function freshDatabase() {
  const client = new PGlite();
  for (const file of fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    await client.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
  }
  return drizzle(client, { schema });
}

/** A pg-boss stand-in holding jobs by id, like the run-scenario queue does. */
function fakeBoss(jobs: Record<string, { state: string }> = {}) {
  const boss = {
    jobs,
    sent: [] as Array<{ data: object; options: { id: string } }>,
    cancelled: [] as string[],
    async getJobById(_name: string, id: string) {
      return boss.jobs[id] ?? null;
    },
    async createQueue() {},
    async send(_name: string, data: object, options: { id: string }) {
      boss.sent.push({ data, options });
      boss.jobs[options.id] = { state: 'created' };
      return options.id;
    },
    async cancel(_name: string, id: string) {
      boss.cancelled.push(id);
    },
  };
  return boss;
}

async function insertRun(minutesAgo: number, extra: Partial<typeof schema.runs.$inferInsert> = {}) {
  const [scenario] = await testDb
    .insert(schema.scenarios)
    .values({ workspaceId: DEFAULT_WORKSPACE_ID, name: 'Checkout', prompt: 'Buy a ticket', url: 'https://shop.example.com' })
    .returning();
  const [run] = await testDb
    .insert(schema.runs)
    .values({ workspaceId: DEFAULT_WORKSPACE_ID, scenarioId: scenario.id, startedAt: new Date(NOW.getTime() - minutesAgo * MIN), ...extra })
    .returning();
  return run;
}

async function runRow(id: string) {
  const [row] = await testDb.select().from(schema.runs).where(eq(schema.runs.id, id));
  return row;
}

describe('watchdog against Postgres', () => {
  const onRunFailed = vi.fn(async () => {});

  beforeEach(async () => {
    testDb = await freshDatabase();
    onRunFailed.mockClear();
  });

  it('leaves runs younger than 5 minutes alone', async () => {
    const run = await insertRun(3);
    const boss = fakeBoss();

    await checkStuckRuns(boss as unknown as PgBoss, onRunFailed, NOW);

    expect(boss.sent).toEqual([]);
    expect((await runRow(run.id)).status).toBe('running');
  });

  it('requeues a run whose job is missing, once, keeping its existing result data', async () => {
    const run = await insertRun(6, { resultJson: { _meta: { external_ref: 'PR-7' } } });
    const boss = fakeBoss();

    await checkStuckRuns(boss as unknown as PgBoss, onRunFailed, NOW);

    expect(boss.sent).toEqual([
      { data: { runId: run.id, scenarioId: run.scenarioId }, options: expect.objectContaining({ id: run.id, retryLimit: 0 }) },
    ]);
    const row = await runRow(run.id);
    expect(row.status).toBe('running');
    expect(row.resultJson).toEqual({
      _meta: { external_ref: 'PR-7' },
      _watchdog: { requeuedAt: NOW.toISOString() },
    });
  });

  it('fails the run and reports it when the requeued job is missing too', async () => {
    const requeuedAt = new Date(NOW.getTime() - 6 * MIN).toISOString();
    const run = await insertRun(12, { resultJson: { _watchdog: { requeuedAt } } });
    const boss = fakeBoss();

    await checkStuckRuns(boss as unknown as PgBoss, onRunFailed, NOW);

    const row = await runRow(run.id);
    expect(row.status).toBe('failed');
    expect(row.completedAt).not.toBeNull();
    expect((row.resultJson as { error: string }).error).toBe(MSG_NEVER_QUEUED);
    expect(boss.sent).toEqual([]);
    expect(onRunFailed).toHaveBeenCalledWith({ runId: run.id, scenarioId: run.scenarioId }, MSG_NEVER_QUEUED);
  });

  it('fails a run whose job failed while the row still says running', async () => {
    const run = await insertRun(20);
    const boss = fakeBoss({ [run.id]: { state: 'failed' } });

    await checkStuckRuns(boss as unknown as PgBoss, onRunFailed, NOW);

    expect((await runRow(run.id)).resultJson).toEqual({ error: msgWorkerLost('failed') });
  });

  it('cancels and fails a job that waited in the queue over an hour', async () => {
    const run = await insertRun(61);
    const boss = fakeBoss({ [run.id]: { state: 'created' } });

    await checkStuckRuns(boss as unknown as PgBoss, onRunFailed, NOW);

    expect(boss.cancelled).toEqual([run.id]);
    expect((await runRow(run.id)).resultJson).toEqual({ error: MSG_START_TOO_LATE });
  });

  it('leaves queued and active jobs under the limits alone', async () => {
    const queued = await insertRun(30);
    const active = await insertRun(90);
    const boss = fakeBoss({ [queued.id]: { state: 'created' }, [active.id]: { state: 'active' } });

    await checkStuckRuns(boss as unknown as PgBoss, onRunFailed, NOW);

    expect((await runRow(queued.id)).status).toBe('running');
    expect((await runRow(active.id)).status).toBe('running');
    expect(boss.cancelled).toEqual([]);
  });
});

describe('failRunIfRunning against Postgres', () => {
  beforeEach(async () => {
    testDb = await freshDatabase();
  });

  it('never overwrites a run that already finished', async () => {
    const run = await insertRun(70, { status: 'completed', resultJson: { passed: 1 } });

    expect(await failRunIfRunning(run.id, 'late')).toBe(false);
    const row = await runRow(run.id);
    expect(row.status).toBe('completed');
    expect(row.resultJson).toEqual({ passed: 1 });
  });

  it('fails a running run and keeps its result data', async () => {
    const run = await insertRun(70, { resultJson: { _meta: { callback_url: 'https://ci.example.com' } } });

    expect(await failRunIfRunning(run.id, 'stopped')).toBe(true);
    const row = await runRow(run.id);
    expect(row.status).toBe('failed');
    expect(row.resultJson).toEqual({ _meta: { callback_url: 'https://ci.example.com' }, error: 'stopped' });
  });
});
