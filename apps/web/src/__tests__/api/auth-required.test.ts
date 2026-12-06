import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '@qualyx/core';
import { WS, freshDatabase, params, request, signInAs, state } from '../helpers';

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
  ['GET', '/api/workspaces', () => import('@/app/api/workspaces/route')],
  ['POST', '/api/workspaces', () => import('@/app/api/workspaces/route')],
  ['POST', '/api/workspaces/switch', () => import('@/app/api/workspaces/switch/route')],
  ['POST', '/api/workspaces/join', () => import('@/app/api/workspaces/join/route')],
  ['GET', '/api/workspaces/members', () => import('@/app/api/workspaces/members/route')],
  ['PATCH', '/api/workspaces/members/[userId]', () => import('@/app/api/workspaces/members/[userId]/route'), { userId: 'ID' }],
  ['DELETE', '/api/workspaces/members/[userId]', () => import('@/app/api/workspaces/members/[userId]/route'), { userId: 'ID' }],
  ['GET', '/api/workspaces/invites', () => import('@/app/api/workspaces/invites/route')],
  ['POST', '/api/workspaces/invites', () => import('@/app/api/workspaces/invites/route')],
  ['DELETE', '/api/workspaces/invites/[id]', () => import('@/app/api/workspaces/invites/[id]/route'), { id: 'ID' }],
  ['GET', '/api/audit', () => import('@/app/api/audit/route')],
];

// Routes for workspace admins (and creating workspaces, for platform admins): an editor gets 403.
const ADMIN_ONLY = new Set([
  'POST /api/integrations',
  'PATCH /api/integrations/[id]',
  'DELETE /api/integrations/[id]',
  'POST /api/integrations/[id]/test',
  'POST /api/workspaces',
  'PATCH /api/workspaces/members/[userId]',
  'DELETE /api/workspaces/members/[userId]',
  'GET /api/workspaces/invites',
  'POST /api/workspaces/invites',
  'DELETE /api/workspaces/invites/[id]',
  'GET /api/audit',
]);

describe('API routes refuse unauthenticated requests', () => {
  let ids: { integration: string; run: string; scenario: string; schedule: string; user: string; invite: string };

  beforeAll(async () => {
    await freshDatabase();
    // Real rows, so a route without an auth check would find something rather than answer 404.
    const [scenario] = await state.db.insert(schema.scenarios).values({ workspaceId: WS, name: 'S', prompt: 'p', url: 'https://a.example' }).returning();
    const [run] = await state.db.insert(schema.runs).values({ workspaceId: WS, scenarioId: scenario.id }).returning();
    const [schedule] = await state.db.insert(schema.schedules).values({ workspaceId: WS, scenarioId: scenario.id, cronExpression: '0 9 * * *', humanSchedule: 'daily' }).returning();
    const [integration] = await state.db.insert(schema.integrations).values({ workspaceId: WS, type: 'webhook', name: 'W', configEncrypted: 'x' }).returning();
    const [user] = await state.db.insert(schema.users).values({ email: 'kept@example.com', name: 'Kept', passwordHash: 'x' }).returning();
    await state.db.insert(schema.workspaceMembers).values({ workspaceId: WS, userId: user.id, role: 'viewer' });
    const [invite] = await state.db.insert(schema.inviteCodes).values({ code: 'KEEP-ME', workspaceId: WS, role: 'viewer' }).returning();
    ids = { integration: integration.id, run: run.id, scenario: scenario.id, schedule: schedule.id, user: user.id, invite: invite.id };
  });

  beforeEach(() => {
    state.session = null;
    delete process.env.QUALYX_API_KEY;
  });

  function idFor(route: string) {
    if (route.startsWith('/api/integrations')) return ids.integration;
    if (route.startsWith('/api/scenarios')) return ids.scenario;
    if (route.startsWith('/api/schedules')) return ids.schedule;
    if (route.startsWith('/api/workspaces/members')) return ids.user;
    if (route.startsWith('/api/workspaces/invites')) return ids.invite;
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
    expect(await state.db.select().from(schema.workspaces)).toHaveLength(1);
    expect(await state.db.select().from(schema.inviteCodes)).toHaveLength(1);
    const kept = await state.db.select().from(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, ids.user));
    expect(kept.map((m) => m.role)).toEqual(['viewer']);
  });
});
