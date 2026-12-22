import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { freshDatabase, state } from '../helpers';
import { QUEUE_SCHEMA } from '@qualyx/core';
import { GET } from '@/app/api/health/route';

vi.mock('@/lib/db', async () => (await import('../helpers')).dbModule);

const exec = (query: string) => state.db.execute(query as never);

// The part of pg-boss's job table the health check reads.
async function createPgBossJobs() {
  await exec(`create schema ${QUEUE_SCHEMA}`);
  await exec(`create table ${QUEUE_SCHEMA}.job (name text not null, state text not null, completed_on timestamptz)`);
}

async function addJob(name: string, jobState: string, completedOn: Date | null = null) {
  await exec(
    `insert into ${QUEUE_SCHEMA}.job (name, state, completed_on) values ('${name}', '${jobState}', ${
      completedOn ? `'${completedOn.toISOString()}'` : 'null'
    })`,
  );
}

const now = new Date('2026-12-07T03:00:00Z');

describe('GET /api/health', () => {
  beforeEach(async () => {
    await freshDatabase();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
  });
  afterEach(() => vi.useRealTimers());

  it('reports the database and a running queue', async () => {
    await createPgBossJobs();
    await addJob('qualyx-schedule-tick', 'completed', new Date(now.getTime() - 5 * 60_000));
    await addJob('qualyx-schedule-tick', 'completed', new Date(now.getTime() - 60_000));
    await addJob('run-scenario', 'created');
    await addJob('run-scenario', 'retry');
    await addJob('run-scenario', 'active');
    await addJob('run-scenario', 'completed', now);

    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'ok',
      db: 'connected',
      queue: {
        status: 'running',
        lastTickAt: new Date(now.getTime() - 60_000).toISOString(),
        waitingRuns: 2,
        activeRuns: 1,
      },
    });
  });

  it('says degraded when the worker has not ticked for over three minutes', async () => {
    await createPgBossJobs();
    await addJob('qualyx-schedule-tick', 'completed', new Date(now.getTime() - 4 * 60_000));

    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('degraded');
    expect(body.queue).toMatchObject({ status: 'stalled', waitingRuns: 0, activeRuns: 0 });
  });

  it('says degraded when the worker never ticked', async () => {
    await createPgBossJobs();
    const body = await (await GET()).json();
    expect(body).toMatchObject({ status: 'degraded', queue: { status: 'stalled', lastTickAt: null } });
  });

  it('reports an unknown queue before pg-boss has created its tables', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'degraded', db: 'connected', queue: { status: 'unknown' } });
  });

  it('answers 503 when the database is down', async () => {
    const real = state.db;
    state.db = { execute: async () => Promise.reject(new Error('connection refused')) } as never;
    try {
      const res = await GET();
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body).toEqual({ status: 'error', db: 'disconnected', queue: { status: 'unknown' } });
      expect(JSON.stringify(body)).not.toContain('refused');
    } finally {
      state.db = real;
    }
  });
});
