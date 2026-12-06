import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '@qualyx/core';
import { WS, freshDatabase, params, request, signInAs, state } from '../helpers';

vi.mock('@/lib/db', async () => (await import('../helpers')).dbModule);
vi.mock('@/lib/auth', async () => (await import('../helpers')).authModule);

const schedules = await import('@/app/api/schedules/route');
const schedule = await import('@/app/api/schedules/[id]/route');

async function addScenario() {
  const [row] = await state.db
    .insert(schema.scenarios)
    .values({ workspaceId: WS, name: 'Checkout', prompt: 'Buy a shirt', url: 'https://shop.example.com' })
    .returning();
  return row;
}

async function stored(id: string) {
  const [row] = await state.db.select().from(schema.schedules).where(eq(schema.schedules.id, id));
  return row;
}

describe('/api/schedules', () => {
  beforeEach(async () => {
    await freshDatabase();
  });

  it('needs a session or API key', async () => {
    expect((await schedules.POST(request('/api/schedules', { body: {} }))).status).toBe(401);
  });

  it('creates a schedule from plain English and computes the next run', async () => {
    await signInAs();
    const scenario = await addScenario();

    const res = await schedules.POST(request('/api/schedules', { body: { scenarioId: scenario.id, scheduleText: 'weekdays at 9am' } }));

    expect(res.status).toBe(201);
    const row = await stored((await res.json()).id);
    expect(row).toMatchObject({ scenarioId: scenario.id, cronExpression: '0 9 * * 1-5', enabled: true });
    expect(row.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it('refuses a bad cron, unclear text, and unknown or malformed scenarios', async () => {
    await signInAs();
    const scenario = await addScenario();
    const post = (body: object) => schedules.POST(request('/api/schedules', { body }));

    expect((await post({ scenarioId: scenario.id, cronExpression: '99 * * * *' })).status).toBe(400);
    expect((await post({ scenarioId: scenario.id, scheduleText: 'when the moon is full' })).status).toBe(400);
    expect((await post({ scenarioId: crypto.randomUUID(), cronExpression: '0 9 * * *' })).status).toBe(404);
    expect((await post({ scenarioId: 'nope', cronExpression: '0 9 * * *' })).status).toBe(400);
    expect(await state.db.select().from(schema.schedules)).toEqual([]);
  });
});

describe('/api/schedules/[id]', () => {
  let id: string;

  beforeEach(async () => {
    await freshDatabase();
    await signInAs();
    const scenario = await addScenario();
    const res = await schedules.POST(request('/api/schedules', { body: { scenarioId: scenario.id, cronExpression: '0 9 * * *' } }));
    id = (await res.json()).id;
  });

  it('pauses a schedule and changes its time', async () => {
    const res = await schedule.PATCH(
      request(`/api/schedules/${id}`, { method: 'PATCH', body: { enabled: false, cronExpression: '30 6 * * 1' } }),
      params({ id }),
    );
    expect(res.status).toBe(200);
    expect(await stored(id)).toMatchObject({ enabled: false, cronExpression: '30 6 * * 1' });
  });

  it('refuses a bad cron and a body that is not JSON', async () => {
    const badCron = await schedule.PATCH(request('/x', { method: 'PATCH', body: { cronExpression: 'nope' } }), params({ id }));
    expect(badCron.status).toBe(400);
    const badJson = await schedule.PATCH(request('/x', { method: 'PATCH', body: '{' }), params({ id }));
    expect(badJson.status).toBe(400);
    expect((await stored(id)).cronExpression).toBe('0 9 * * *');
  });

  it('returns 404 for malformed ids instead of a database error', async () => {
    expect((await schedule.GET(request('/x'), params({ id: 'nope' }))).status).toBe(404);
    expect((await schedule.PATCH(request('/x', { method: 'PATCH', body: { enabled: false } }), params({ id: 'nope' }))).status).toBe(404);
    expect((await schedule.DELETE(request('/x', { method: 'DELETE' }), params({ id: 'nope' }))).status).toBe(404);
  });

  it('deletes a schedule', async () => {
    await schedule.DELETE(request('/x', { method: 'DELETE' }), params({ id }));
    expect(await stored(id)).toBeUndefined();
  });

  it('needs a session', async () => {
    state.session = null;
    expect((await schedule.DELETE(request('/x', { method: 'DELETE' }), params({ id }))).status).toBe(401);
    expect(await stored(id)).toBeDefined();
  });
});
