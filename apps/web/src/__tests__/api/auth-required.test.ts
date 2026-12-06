import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { schema } from '@qualyx/core';
import { freshDatabase, params, request, signInAs, state } from '../helpers';

vi.mock('@/lib/db', async () => (await import('../helpers')).dbModule);
vi.mock('@/lib/auth', async () => (await import('../helpers')).authModule);
vi.mock('pg-boss', async () => (await import('../helpers')).pgBossModule);

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

// Every API route except sign-in, sign-up, password reset and the health check. A route added later
// without an auth check should be added here too.
const ROUTES: Array<[string, string, () => Promise<Record<string, unknown>>, Record<string, string>?]> = [
  ['GET', '/api/integrations', () => import('@/app/api/integrations/route')],
  ['POST', '/api/integrations', () => import('@/app/api/integrations/route')],
  ['GET', '/api/integrations/[id]', () => import('@/app/api/integrations/[id]/route'), { id: 'ID' }],
  ['PATCH', '/api/integrations/[id]', () => import('@/app/api/integrations/[id]/route'), { id: 'ID' }],
  ['DELETE', '/api/integrations/[id]', () => import('@/app/api/integrations/[id]/route'), { id: 'ID' }],
  ['POST', '/api/integrations/[id]/test', () => import('@/app/api/integrations/[id]/test/route'), { id: 'ID' }],
  ['POST', '/api/runs', () => import('@/app/api/runs/route')],
  ['POST', '/api/runs/[id]/cancel', () => import('@/app/api/runs/[id]/cancel/route'), { id: 'ID' }],
  ['POST', '/api/runs/[id]/notify', () => import('@/app/api/runs/[id]/notify/route'), { id: 'ID' }],
  ['GET', '/api/runs/[id]/report', () => import('@/app/api/runs/[id]/report/route'), { id: 'ID' }],
  ['GET', '/api/runs/[id]/stream', () => import('@/app/api/runs/[id]/stream/route'), { id: 'ID' }],
  ['GET', '/api/scenarios', () => import('@/app/api/scenarios/route')],
  ['POST', '/api/scenarios', () => import('@/app/api/scenarios/route')],
  ['GET', '/api/scenarios/[id]', () => import('@/app/api/scenarios/[id]/route'), { id: 'ID' }],
  ['PATCH', '/api/scenarios/[id]', () => import('@/app/api/scenarios/[id]/route'), { id: 'ID' }],
  ['DELETE', '/api/scenarios/[id]', () => import('@/app/api/scenarios/[id]/route'), { id: 'ID' }],
  ['GET', '/api/schedules', () => import('@/app/api/schedules/route')],
  ['POST', '/api/schedules', () => import('@/app/api/schedules/route')],
  ['GET', '/api/schedules/[id]', () => import('@/app/api/schedules/[id]/route'), { id: 'ID' }],
  ['PATCH', '/api/schedules/[id]', () => import('@/app/api/schedules/[id]/route'), { id: 'ID' }],
  ['DELETE', '/api/schedules/[id]', () => import('@/app/api/schedules/[id]/route'), { id: 'ID' }],
  ['POST', '/api/v1/mcp', () => import('@/app/api/v1/mcp/route')],
  ['POST', '/api/v1/qa/flows/compile', () => import('@/app/api/v1/qa/flows/compile/route')],
  ['GET', '/api/v1/qa/flows', () => import('@/app/api/v1/qa/flows/route')],
  ['POST', '/api/v1/qa/flows', () => import('@/app/api/v1/qa/flows/route')],
  ['GET', '/api/v1/qa/runs', () => import('@/app/api/v1/qa/runs/route')],
  ['POST', '/api/v1/qa/runs', () => import('@/app/api/v1/qa/runs/route')],
  ['GET', '/api/v1/qa/runs/[id]', () => import('@/app/api/v1/qa/runs/[id]/route'), { id: 'ID' }],
  ['GET', '/api/v1/qa/runs/[id]/screenshots/[file]', () => import('@/app/api/v1/qa/runs/[id]/screenshots/[file]/route'), { id: 'ID', file: 'a.png' }],
];

// Admin-only routes: a signed-in member gets 403.
const ADMIN_ONLY = new Set(['POST /api/integrations', 'PATCH /api/integrations/[id]', 'DELETE /api/integrations/[id]', 'POST /api/integrations/[id]/test']);

describe('API routes refuse unauthenticated requests', () => {
  let ids: { integration: string; run: string; scenario: string; schedule: string };

  beforeAll(async () => {
    await freshDatabase();
    // Real rows, so a route without an auth check would find something rather than answer 404.
    const [scenario] = await state.db.insert(schema.scenarios).values({ name: 'S', prompt: 'p', url: 'https://a.example' }).returning();
    const [run] = await state.db.insert(schema.runs).values({ scenarioId: scenario.id }).returning();
    const [schedule] = await state.db.insert(schema.schedules).values({ scenarioId: scenario.id, cronExpression: '0 9 * * *', humanSchedule: 'daily' }).returning();
    const [integration] = await state.db.insert(schema.integrations).values({ type: 'webhook', name: 'W', configEncrypted: 'x' }).returning();
    ids = { integration: integration.id, run: run.id, scenario: scenario.id, schedule: schedule.id };
  });

  beforeEach(() => {
    state.session = null;
    delete process.env.QUALYX_API_KEY;
  });

  function idFor(route: string) {
    if (route.startsWith('/api/integrations')) return ids.integration;
    if (route.startsWith('/api/scenarios')) return ids.scenario;
    if (route.startsWith('/api/schedules')) return ids.schedule;
    return ids.run;
  }

  async function call(method: string, route: string, load: () => Promise<Record<string, unknown>>, p?: Record<string, string>) {
    const mod = await load();
    const handler = mod[method] as Handler;
    const routeParams = Object.fromEntries(Object.entries(p ?? {}).map(([k, v]) => [k, v === 'ID' ? idFor(route) : v]));
    const body = method === 'GET' || method === 'DELETE' ? undefined : {};
    return handler(request(route, { method, body }), params(routeParams));
  }

  it.each(ROUTES)('%s %s needs a session or API key', async (method, route, load, p) => {
    const res = await call(method, route, load, p);
    expect(res.status).toBe(401);
  });

  it.each(ROUTES.filter(([m, r]) => ADMIN_ONLY.has(`${m} ${r}`)))('%s %s is for admins only', async (method, route, load, p) => {
    await signInAs('member');
    const res = await call(method, route, load, p);
    expect(res.status).toBe(403);
  });

  it('leaves the data untouched', async () => {
    expect(await state.db.select().from(schema.scenarios)).toHaveLength(1);
    expect(await state.db.select().from(schema.schedules)).toHaveLength(1);
    expect(await state.db.select().from(schema.integrations)).toHaveLength(1);
    const [run] = await state.db.select().from(schema.runs);
    expect(run.status).toBe('running');
  });
});
