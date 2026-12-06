import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema, JOB_RUN_SCENARIO, RUN_QUEUE_OPTIONS } from '@qualyx/core';
import { WS, boss, freshDatabase, params, request, signInAs, state } from '../helpers';

vi.mock('@/lib/db', async () => (await import('../helpers')).dbModule);
vi.mock('@/lib/auth', async () => (await import('../helpers')).authModule);
vi.mock('pg-boss', async () => (await import('../helpers')).pgBossModule);

const runs = await import('@/app/api/runs/route');
const cancel = await import('@/app/api/runs/[id]/cancel/route');

async function addScenario() {
  const [row] = await state.db
    .insert(schema.scenarios)
    .values({ workspaceId: WS, name: 'Checkout', prompt: 'Buy a shirt', url: 'https://shop.example.com' })
    .returning();
  return row;
}

async function run(id: string) {
  const [row] = await state.db.select().from(schema.runs).where(eq(schema.runs.id, id));
  return row;
}

describe('POST /api/runs', () => {
  beforeEach(async () => {
    await freshDatabase();
  });

  it('needs a session', async () => {
    expect((await runs.POST(request('/api/runs', { body: { scenarioId: crypto.randomUUID() } }))).status).toBe(401);
  });

  it('creates a running run and queues its job under the run id', async () => {
    const user = await signInAs();
    const scenario = await addScenario();

    const res = await runs.POST(request('/api/runs', { body: { scenarioId: scenario.id } }));

    expect(res.status).toBe(201);
    const { runId } = await res.json();
    expect(await run(runId)).toMatchObject({ status: 'running', triggeredBy: 'manual', triggeredByUser: user.id });
    expect(boss.queues.has(JOB_RUN_SCENARIO)).toBe(true);
    expect(boss.sent).toEqual([
      {
        name: JOB_RUN_SCENARIO,
        data: { runId, scenarioId: scenario.id },
        options: { ...RUN_QUEUE_OPTIONS, id: runId },
      },
    ]);
  });

  it('marks the run failed instead of leaving it running when the job is not queued', async () => {
    await signInAs();
    const scenario = await addScenario();
    boss.failSend = true;

    const res = await runs.POST(request('/api/runs', { body: { scenarioId: scenario.id } }));

    expect(res.status).toBe(503);
    const [row] = await state.db.select().from(schema.runs);
    expect(row.status).toBe('failed');
    expect((row.resultJson as { error: string }).error).toMatch(/was not queued/);
  });

  it('returns 404 for an unknown scenario and 400 for a missing or malformed one', async () => {
    await signInAs();
    expect((await runs.POST(request('/api/runs', { body: { scenarioId: crypto.randomUUID() } }))).status).toBe(404);
    expect((await runs.POST(request('/api/runs', { body: {} }))).status).toBe(400);
    expect((await runs.POST(request('/api/runs', { body: { scenarioId: 'nope' } }))).status).toBe(400);
    expect((await runs.POST(request('/api/runs', { body: '{oops' }))).status).toBe(400);
    expect((await runs.POST(request('/api/runs', { body: '[1]' }))).status).toBe(400);
    expect(boss.sent).toEqual([]);
    expect(await state.db.select().from(schema.runs)).toEqual([]);
  });
});

describe('POST /api/runs/[id]/cancel', () => {
  beforeEach(async () => {
    await freshDatabase();
  });

  it('cancels a running run and its job', async () => {
    await signInAs();
    const scenario = await addScenario();
    const { runId } = await (await runs.POST(request('/api/runs', { body: { scenarioId: scenario.id } }))).json();

    const res = await cancel.POST(request(`/api/runs/${runId}/cancel`, { method: 'POST' }), params({ id: runId }));

    expect(res.status).toBe(200);
    expect((await run(runId)).status).toBe('cancelled');
    expect(boss.cancelled).toEqual([{ name: JOB_RUN_SCENARIO, id: runId }]);
  });

  it('refuses to cancel a finished run', async () => {
    await signInAs();
    const scenario = await addScenario();
    const [done] = await state.db.insert(schema.runs).values({ workspaceId: WS, scenarioId: scenario.id, status: 'completed' }).returning();

    const res = await cancel.POST(request('/x', { method: 'POST' }), params({ id: done.id }));

    expect(res.status).toBe(400);
    expect((await run(done.id)).status).toBe('completed');
  });

  it('returns 404 for unknown and malformed run ids', async () => {
    await signInAs();
    expect((await cancel.POST(request('/x', { method: 'POST' }), params({ id: crypto.randomUUID() }))).status).toBe(404);
    expect((await cancel.POST(request('/x', { method: 'POST' }), params({ id: 'not-a-uuid' }))).status).toBe(404);
  });
});
