import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '@qualyx/core';
import { WS, boss, freshDatabase, request, signInAs, state } from '../helpers';

vi.mock('@/lib/db', async () => (await import('../helpers')).dbModule);
vi.mock('@/lib/auth', async () => (await import('../helpers')).authModule);
vi.mock('pg-boss', async () => (await import('../helpers')).pgBossModule);

const qaRuns = await import('@/app/api/v1/qa/runs/route');
const qaFlows = await import('@/app/api/v1/qa/flows/route');
const runs = await import('@/app/api/runs/route');
const mcp = await import('@/app/api/v1/mcp/route');

const API_KEY = 'limits-key-0123456789';
const withKey = { authorization: `Bearer ${API_KEY}` };
const brief = { url: 'https://www.blue-style.cz', task_description: 'Open the home page and check the menu' };

async function setLimits(values: Partial<typeof schema.workspaces.$inferInsert>) {
  await state.db.update(schema.workspaces).set(values).where(eq(schema.workspaces.id, WS));
}

async function count(table: typeof schema.runs | typeof schema.scenarios) {
  return (await state.db.select().from(table)).length;
}

describe('workspace run limits on every way to start a run', () => {
  beforeEach(async () => {
    await freshDatabase();
    boss.queues.add('run-scenario');
    process.env.QUALYX_API_KEY = API_KEY;
  });
  afterEach(() => {
    delete process.env.QUALYX_API_KEY;
    delete process.env.QUALYX_MONTHLY_BUDGET_USD;
  });

  it('answers 429 with Retry-After at the concurrent limit and saves nothing', async () => {
    await setLimits({ maxConcurrentRuns: 1 });
    expect((await qaRuns.POST(request('/x', { body: brief, headers: withKey }))).status).toBe(201);

    const res = await qaRuns.POST(request('/x', { body: brief, headers: withKey }));
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(await res.json()).toMatchObject({ limit: 'concurrent_runs', retry_after_seconds: 60 });
    expect(await count(schema.runs)).toBe(1);
    expect(await count(schema.scenarios)).toBe(1);
    expect(boss.sent).toHaveLength(1);
  });

  it('frees the slot when the run ends', async () => {
    await setLimits({ maxConcurrentRuns: 1 });
    await qaRuns.POST(request('/x', { body: brief, headers: withKey }));
    await state.db.update(schema.runs).set({ status: 'completed' });
    expect((await qaRuns.POST(request('/x', { body: brief, headers: withKey }))).status).toBe(201);
  });

  it('stops at the monthly budget and the platform budget', async () => {
    await state.db.insert(schema.runs).values({ workspaceId: WS, status: 'completed', costUsd: 20 });
    expect((await (await qaRuns.POST(request('/x', { body: brief, headers: withKey }))).json()).limit).toBe('monthly_budget');

    await setLimits({ monthlyBudgetUsd: 50 });
    process.env.QUALYX_MONTHLY_BUDGET_USD = '20';
    expect((await (await qaRuns.POST(request('/x', { body: brief, headers: withKey }))).json()).limit).toBe('platform_budget');
  });

  it('refuses a flow with run_now as a whole, but saves a flow without it', async () => {
    await setLimits({ maxRunsPerDay: 0 });
    const flow = { brief: 'Check that https://www.blue-style.cz shows the shop menu' };

    const refused = await qaFlows.POST(request('/x', { body: { ...flow, run_now: true }, headers: withKey }));
    expect(refused.status).toBe(429);
    expect(await count(schema.scenarios)).toBe(0);

    expect((await qaFlows.POST(request('/x', { body: flow, headers: withKey }))).status).toBe(201);
  });

  it('applies to runs started from the dashboard', async () => {
    await signInAs('member', { [WS]: 'runner' });
    const [scenario] = await state.db
      .insert(schema.scenarios)
      .values({ workspaceId: WS, name: 'Home', prompt: 'p', url: 'https://www.blue-style.cz' })
      .returning();
    await setLimits({ maxConcurrentRuns: 0 });
    const res = await runs.POST(request('/api/runs', { body: { scenarioId: scenario.id } }));
    expect(res.status).toBe(429);
    expect(await count(schema.runs)).toBe(0);
  });

  it('gives MCP clients a JSON-RPC error with the request id', async () => {
    await setLimits({ maxConcurrentRuns: 0 });
    const res = await mcp.POST(
      request('/api/v1/mcp', {
        headers: withKey,
        body: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'qualyx.run_qa_test', arguments: brief } },
      }),
    );
    // 200: MCP clients only show the agent JSON-RPC errors that come with HTTP 200.
    expect(res.status).toBe(200);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(await res.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32029, data: { limit: 'concurrent_runs', retry_after_seconds: 60 } },
    });
    expect(await count(schema.scenarios)).toBe(0);
  });
});

describe('GET and PATCH /api/workspaces/limits', () => {
  const limitsRoute = () => import('@/app/api/workspaces/limits/route');

  beforeEach(async () => {
    await freshDatabase();
  });

  it('shows limits and usage to members of the workspace', async () => {
    await signInAs('member', { [WS]: 'viewer' });
    await state.db.insert(schema.runs).values({ workspaceId: WS, status: 'running', costUsd: 0.25 });
    const res = await (await limitsRoute()).GET(request('/x'));
    expect(await res.json()).toEqual({
      limits: { max_runs_per_day: 50, max_concurrent_runs: 2, monthly_budget_usd: 20 },
      usage: { runs_last_24h: 1, running_now: 1, spent_this_month_usd: 0.25 },
    });
  });

  it('lets only platform admins change them, logs it, and null resets to the default', async () => {
    const { PATCH } = await limitsRoute();
    await signInAs('member', { [WS]: 'admin' });
    expect((await PATCH(request('/x', { method: 'PATCH', body: { max_runs_per_day: 500 } }))).status).toBe(403);

    await signInAs('admin');
    const res = await PATCH(request('/x', { method: 'PATCH', body: { max_runs_per_day: 10, monthly_budget_usd: 7.5 } }));
    expect((await res.json()).limits).toEqual({ max_runs_per_day: 10, max_concurrent_runs: 2, monthly_budget_usd: 7.5 });
    const [event] = await state.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'workspace.limits_update'));
    expect(event.metadata).toEqual({ maxRunsPerDay: 10, monthlyBudgetUsd: 7.5 });

    const reset = await PATCH(request('/x', { method: 'PATCH', body: { max_runs_per_day: null } }));
    expect((await reset.json()).limits.max_runs_per_day).toBe(50);
  });

  it('rejects bad values', async () => {
    const { PATCH } = await limitsRoute();
    await signInAs('admin');
    for (const body of [{}, { max_runs_per_day: -1 }, { max_concurrent_runs: 1.5 }, { monthly_budget_usd: 'lots' }]) {
      expect((await PATCH(request('/x', { method: 'PATCH', body }))).status).toBe(400);
    }
  });
});
