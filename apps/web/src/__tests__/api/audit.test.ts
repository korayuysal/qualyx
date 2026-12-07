import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import bcryptjs from 'bcryptjs';
import { and, asc, eq } from 'drizzle-orm';
import { encryptSecret, hashResetToken, schema } from '@qualyx/core';
import { WS, addWorkspace, freshDatabase, params, request, signInAs, state } from '../helpers';

vi.mock('@/lib/db', async () => (await import('../helpers')).dbModule);
vi.mock('@/lib/auth', async () => (await import('../helpers')).authModule);
vi.mock('pg-boss', async () => (await import('../helpers')).pgBossModule);
// Channels would send real messages: report a delivery instead.
vi.mock('@qualyx/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qualyx/core')>()),
  sendTestIntegrationNotification: async () => ({ status: 'sent' }),
  dispatchStoredIntegration: async () => ({ status: 'sent' }),
}));

const scenarios = await import('@/app/api/scenarios/route');
const scenario = await import('@/app/api/scenarios/[id]/route');
const schedules = await import('@/app/api/schedules/route');
const schedule = await import('@/app/api/schedules/[id]/route');
const integrations = await import('@/app/api/integrations/route');
const integration = await import('@/app/api/integrations/[id]/route');
const integrationTest = await import('@/app/api/integrations/[id]/test/route');
const runs = await import('@/app/api/runs/route');
const cancel = await import('@/app/api/runs/[id]/cancel/route');
const notify = await import('@/app/api/runs/[id]/notify/route');
const qaRuns = await import('@/app/api/v1/qa/runs/route');
const flows = await import('@/app/api/v1/qa/flows/route');
const mcp = await import('@/app/api/v1/mcp/route');
const workspaces = await import('@/app/api/workspaces/route');
const join = await import('@/app/api/workspaces/join/route');
const member = await import('@/app/api/workspaces/members/[userId]/route');
const invites = await import('@/app/api/workspaces/invites/route');
const invite = await import('@/app/api/workspaces/invites/[id]/route');
const register = await import('@/app/api/auth/register/route');
const auditApi = await import('@/app/api/audit/route');
const resetRoute = await import('@/app/api/auth/reset-password/route');
const { authorizeCredentials } = await import('@/lib/credentials');

// The right-most entry is the one Caddy added; the ones before it come from the client.
const IP = { 'x-forwarded-for': '198.51.100.66, 203.0.113.9' };

async function events(where = {} as { action?: string }) {
  const rows = await state.db.select().from(schema.auditEvents).orderBy(asc(schema.auditEvents.createdAt));
  return where.action ? rows.filter((r) => r.action === where.action) : rows;
}

async function only(action: string) {
  const rows = await events({ action });
  expect(rows, `one ${action} event`).toHaveLength(1);
  return rows[0];
}

async function addScenario(workspaceId = WS) {
  const [row] = await state.db
    .insert(schema.scenarios)
    .values({ workspaceId, name: 'Checkout', prompt: 'Buy a shirt', url: 'https://shop.example.com' })
    .returning();
  return row;
}

async function addChannel(workspaceId = WS) {
  const [row] = await state.db
    .insert(schema.integrations)
    .values({ workspaceId, type: 'webhook', name: 'Hook', configEncrypted: 'pending' })
    .returning();
  await state.db
    .update(schema.integrations)
    .set({ configEncrypted: encryptSecret(JSON.stringify({ url: 'https://hooks.example.com/x' }), undefined, `${row.id}:webhook`) })
    .where(eq(schema.integrations.id, row.id));
  return row;
}

function json(body: unknown, headers: Record<string, string> = IP) {
  return { body, headers };
}

describe('changes are logged with who, what and where', () => {
  beforeEach(async () => {
    await freshDatabase();
    // These tests start several runs that no worker finishes; run limits are tested in run-limits.test.ts.
    await state.db.update(schema.workspaces).set({ maxConcurrentRuns: 100 }).where(eq(schema.workspaces.id, WS));
  });

  it('scenarios: create, update (field names only), delete', async () => {
    const user = await signInAs();
    const res = await scenarios.POST(request('/x', json({ prompt: 'Buy a shirt', url: 'https://shop.example.com', name: 'Buy' })));
    expect(res.status).toBe(201);
    const { id } = await res.json();
    expect(await only('scenario.create')).toMatchObject({
      workspaceId: WS,
      actorType: 'user',
      actorUserId: user.id,
      targetType: 'scenario',
      targetId: id,
      ip: '203.0.113.9',
      metadata: { name: 'Buy' },
    });

    expect((await scenario.PATCH(request('/x', { ...json({ name: 'Buy now', url: 'https://shop.example.com' }), method: 'PATCH' }), params({ id }))).status).toBe(200);
    expect((await only('scenario.update')).metadata).toEqual({ name: 'Buy now', changed: ['name'] });

    expect((await scenario.DELETE(request('/x', { method: 'DELETE', headers: IP }), params({ id }))).status).toBe(200);
    expect(await only('scenario.delete')).toMatchObject({ targetId: id, metadata: { name: 'Buy now' } });
  });

  it('schedules: create, update, delete', async () => {
    await signInAs();
    const sc = await addScenario();
    const res = await schedules.POST(request('/x', json({ scenarioId: sc.id, cronExpression: '0 9 * * *' })));
    expect(res.status).toBe(201);
    const { id } = await res.json();
    expect((await only('schedule.create')).metadata).toEqual({ scenarioId: sc.id, cronExpression: '0 9 * * *', enabled: true });

    await schedule.PATCH(request('/x', { body: { enabled: false }, method: 'PATCH' }), params({ id }));
    expect((await only('schedule.update')).metadata).toMatchObject({ changed: ['enabled'], enabled: false });

    await schedule.DELETE(request('/x', { method: 'DELETE' }), params({ id }));
    expect(await only('schedule.delete')).toMatchObject({ targetId: id, metadata: { scenarioId: sc.id } });
  });

  it('integrations: never logs secrets, only that the config changed', async () => {
    await signInAs('admin');
    const secret = 'msk_live_secret_123';
    const created = await integrations.POST(request('/x', json({ type: 'mailosaur', name: 'Inbox', config: { api_key: secret, server_id: 'abcd1234' } })));
    expect(created.status).toBe(201);
    const { id } = await created.json();
    await integration.PATCH(
      request('/x', { body: { name: 'Inbox 2', config: { api_key: `${secret}-2`, server_id: 'abcd1234' } }, method: 'PATCH' }),
      params({ id }),
    );
    await integrationTest.POST(request('/x', { method: 'POST' }), params({ id }));
    await integration.DELETE(request('/x', { method: 'DELETE' }), params({ id }));

    const rows = await events();
    expect(rows.map((r) => r.action)).toEqual(['integration.create', 'integration.update', 'integration.test', 'integration.delete']);
    expect(rows[1].metadata).toEqual({ name: 'Inbox 2', type: 'mailosaur', changed: ['name', 'config'] });
    expect(rows[2].metadata).toMatchObject({ status: 'sent' });
    expect(JSON.stringify(rows)).not.toContain(secret);
  });

  it('runs: started by the user, cancelled by the user, re-sent reports', async () => {
    const user = await signInAs();
    const sc = await addScenario();
    const channel = await addChannel();
    const res = await runs.POST(request('/x', json({ scenarioId: sc.id })));
    const { runId } = await res.json();
    expect(await only('run.started')).toMatchObject({ actorType: 'user', actorUserId: user.id, targetId: runId, ip: '203.0.113.9' });

    expect((await cancel.POST(request('/x', { method: 'POST', headers: IP }), params({ id: runId }))).status).toBe(200);
    expect(await only('run.cancelled')).toMatchObject({ actorType: 'user', actorUserId: user.id, ip: '203.0.113.9' });
    // A second cancel changes nothing and logs nothing.
    expect((await cancel.POST(request('/x', { method: 'POST' }), params({ id: runId }))).status).toBe(400);
    expect(await events({ action: 'run.cancelled' })).toHaveLength(1);

    expect((await notify.POST(request('/x', { body: { integrationId: channel.id } }), params({ id: runId }))).status).toBe(200);
    expect(await only('run.notify')).toMatchObject({ targetId: runId, metadata: { integrationId: channel.id, status: 'sent' } });
  });

  it('a scenario delete names the schedules it took along; a channel delete names where it was removed', async () => {
    await signInAs('admin');
    const sc = await addScenario();
    const channel = await addChannel();
    await state.db.update(schema.scenarios).set({ notificationChannelIds: [channel.id] }).where(eq(schema.scenarios.id, sc.id));
    const [sched] = await state.db
      .insert(schema.schedules)
      .values({ workspaceId: WS, scenarioId: sc.id, cronExpression: '0 9 * * *', humanSchedule: 'daily', notificationChannelIds: [channel.id] })
      .returning();

    await integration.DELETE(request('/x', { method: 'DELETE' }), params({ id: channel.id }));
    expect((await only('integration.delete')).metadata).toEqual({
      name: 'Hook', type: 'webhook', removedFromScenarioIds: [sc.id], removedFromScheduleIds: [sched.id],
    });

    await scenario.DELETE(request('/x', { method: 'DELETE' }), params({ id: sc.id }));
    expect((await only('scenario.delete')).metadata).toEqual({ name: 'Checkout', deletedScheduleIds: [sched.id] });
  });

  it('MCP flows and re-sent reports are logged', async () => {
    const user = await signInAs();
    const channel = await addChannel();
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await mcp.POST(request('/x', { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } }));
      const body = await res.json();
      expect(body.error).toBeUndefined();
      return JSON.parse(body.result.content[0].text);
    };
    const flow = await call('qualyx.create_qa_flow', { brief: 'Check https://shop.example.com checkout every day at 9am', run_now: true });
    await call('qualyx.send_run_report', { run_id: flow.run_id, integration_id: channel.id });

    expect((await events()).map((e) => [e.action, e.actorUserId]).sort()).toEqual([
      ['run.notify', user.id],
      ['run.started', user.id],
      ['scenario.create', user.id],
      ['schedule.create', user.id],
    ]);
    expect(await only('run.notify')).toMatchObject({ targetId: flow.run_id, metadata: { via: 'mcp', integrationId: channel.id } });
  });

  it('API key requests are logged as the API key, through the v1 API and MCP too', async () => {
    process.env.QUALYX_API_KEY = 'audit-key';
    try {
      const key = { authorization: 'Bearer audit-key' };
      const qa = await qaRuns.POST(request('/x', { body: { url: 'https://shop.example.com', task_description: 'Buy a shirt' }, headers: key }));
      expect(qa.status).toBe(201);
      const flow = await flows.POST(request('/x', { body: { brief: 'Check https://shop.example.com every day at 9am', run_now: true }, headers: key }));
      expect(flow.status).toBe(201);
      const tool = await mcp.POST(request('/x', {
        body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'qualyx.run_qa_test', arguments: { url: 'https://shop.example.com', task_description: 'Buy' } } },
        headers: key,
      }));
      expect((await tool.json()).error).toBeUndefined();

      const rows = await events();
      expect(rows.map((r) => r.action).sort()).toEqual([
        'run.started', 'run.started', 'run.started',
        'scenario.create', 'scenario.create', 'scenario.create',
        'schedule.create',
      ]);
      expect(new Set(rows.map((r) => `${r.actorType}:${r.actorUserId}:${r.workspaceId}`))).toEqual(new Set([`api_key:null:${WS}`]));
    } finally {
      delete process.env.QUALYX_API_KEY;
    }
  });

  it('runs started by a signed-in user through the v1 API and MCP name that user and address', async () => {
    const user = await signInAs();
    expect((await qaRuns.POST(request('/x', json({ url: 'https://shop.example.com', task_description: 'Buy a shirt' })))).status).toBe(201);
    expect((await flows.POST(request('/x', json({ brief: 'Check https://shop.example.com', run_now: true })))).status).toBe(201);
    const tool = await mcp.POST(request('/x', json({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'qualyx.run_qa_test', arguments: { url: 'https://shop.example.com', task_description: 'Buy' } },
    })));
    expect((await tool.json()).error).toBeUndefined();
    const started = await events({ action: 'run.started' });
    expect(started.map((e) => [e.actorType, e.actorUserId, e.ip])).toEqual([
      ['user', user.id, '203.0.113.9'], ['user', user.id, '203.0.113.9'], ['user', user.id, '203.0.113.9'],
    ]);
  });

  it('a change that changes nothing is not logged', async () => {
    const admin = await signInAs('admin');
    const sc = await addScenario();
    const viewer = await signInAs('member', { [WS]: 'viewer' });
    state.session = { user: { id: admin.id, email: admin.email, name: admin.name, role: 'admin' } };
    await scenario.PATCH(request('/x', { body: { name: 'Checkout' }, method: 'PATCH' }), params({ id: sc.id }));
    expect((await member.PATCH(request('/x', { body: { role: 'viewer' }, method: 'PATCH' }), params({ userId: viewer.id }))).status).toBe(200);
    expect(await events()).toEqual([]);
  });

  it('MCP calls by a signed-in user are credited to that user', async () => {
    const user = await signInAs();
    const sc = await addScenario();
    const res = await mcp.POST(request('/x', {
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'qualyx.schedule_qa_flow', arguments: { scenario_id: sc.id, schedule: 'every day at 9am' } } },
    }));
    expect((await res.json()).error).toBeUndefined();
    expect(await only('schedule.create')).toMatchObject({ actorType: 'user', actorUserId: user.id, metadata: { via: 'mcp' } });
  });

  it('workspaces, invites, joining, roles and removal', async () => {
    const admin = await signInAs('admin');
    const created = await workspaces.POST(request('/x', { body: { name: 'QA EU' } }));
    const ws = await created.json();
    expect(await only('workspace.create')).toMatchObject({ workspaceId: ws.id, actorUserId: admin.id, metadata: { name: 'QA EU', slug: 'qa-eu' } });

    const inv = await (await invites.POST(request('/x', { body: { role: 'viewer' } }))).json();
    const created_ = await only('invite.create');
    expect(created_).toMatchObject({ workspaceId: WS, targetId: inv.id, metadata: { role: 'viewer' } });
    expect(JSON.stringify(created_)).not.toContain(inv.code);

    const joiner = await signInAs('member', { [ws.id]: 'editor' });
    expect((await join.POST(request('/x', { body: { inviteCode: inv.code } }))).status).toBe(200);
    expect(await only('member.join')).toMatchObject({ workspaceId: WS, actorUserId: joiner.id, targetId: joiner.id, metadata: { role: 'viewer' } });

    state.session = { user: { id: admin.id, email: admin.email, name: admin.name, role: 'admin' } };
    await member.PATCH(request('/x', { body: { role: 'runner' }, method: 'PATCH' }), params({ userId: joiner.id }));
    expect(await only('member.role_change')).toMatchObject({ targetId: joiner.id, metadata: { from: 'viewer', to: 'runner' } });
    await member.DELETE(request('/x', { method: 'DELETE' }), params({ userId: joiner.id }));
    expect(await only('member.remove')).toMatchObject({ targetId: joiner.id, metadata: { role: 'runner' } });

    const second = await (await invites.POST(request('/x', { body: { role: 'editor' } }))).json();
    await invite.DELETE(request('/x', { method: 'DELETE' }), params({ id: second.id }));
    expect(await only('invite.revoke')).toMatchObject({ targetId: second.id });
  });

  it('sign-ups are logged in the workspace of the invite', async () => {
    await state.db.insert(schema.inviteCodes).values({ code: 'WELCOME', workspaceId: WS, role: 'runner' });
    const res = await register.POST(request('/x', json({ email: 'new@example.com', name: 'New', password: 'correct horse battery', inviteCode: 'WELCOME' })));
    const { userId } = await res.json();
    expect(await only('user.register')).toMatchObject({
      workspaceId: WS, actorUserId: userId, ip: '203.0.113.9', metadata: { email: 'new@example.com', role: 'runner' },
    });
  });

  it('logs nothing when a change is refused or not found', async () => {
    const other = await addWorkspace();
    const theirs = await addScenario(other.id);
    await signInAs('member', { [WS]: 'viewer' });
    await scenarios.POST(request('/x', { body: { prompt: 'p', url: 'https://a.example' } }));
    await signInAs();
    await scenario.PATCH(request('/x', { body: { name: 'mine now' }, method: 'PATCH' }), params({ id: theirs.id }));
    await scenario.DELETE(request('/x', { method: 'DELETE' }), params({ id: theirs.id }));
    await scenarios.POST(request('/x', { body: { prompt: 'p', url: 'not a url' } }));
    expect(await events()).toEqual([]);
  });

  it('rolls the change back when its audit event cannot be written', async () => {
    await signInAs();
    const sc = await addScenario();
    await state.db.execute(`ALTER TABLE audit_events ADD CONSTRAINT no_deletes CHECK (action <> 'scenario.delete')` as never);
    await expect(scenario.DELETE(request('/x', { method: 'DELETE' }), params({ id: sc.id }))).rejects.toThrow();
    expect(await state.db.select().from(schema.scenarios).where(eq(schema.scenarios.id, sc.id))).toHaveLength(1);
  });
});

describe('password reset', () => {
  beforeEach(async () => {
    await freshDatabase();
  });

  it('logs the new password with the address it came from', async () => {
    const [user] = await state.db.insert(schema.users).values({ email: 'r@example.com', name: 'R', passwordHash: 'x' }).returning();
    await state.db.insert(schema.passwordResetTokens).values({ userId: user.id, tokenHash: hashResetToken('tok'), expiresAt: new Date(Date.now() + 60_000) });
    const res = await resetRoute.POST(request('/x', json({ token: 'tok', password: 'a long new password' })));
    expect(res.status).toBe(200);
    expect(await only('user.password_changed')).toMatchObject({ actorUserId: user.id, ip: '203.0.113.9' });
  });
});

describe('sign-ins', () => {
  beforeEach(async () => {
    await freshDatabase();
  });
  afterEach(() => vi.restoreAllMocks());

  it('logs successful and failed attempts outside any workspace, never the password', async () => {
    const [user] = await state.db
      .insert(schema.users)
      .values({ email: 'ana@example.com', name: 'Ana', passwordHash: await bcryptjs.hash('right password', 4) })
      .returning();
    const req = request('/x', { headers: IP });

    expect(await authorizeCredentials({ email: 'ana@example.com', password: 'right password' }, req)).toMatchObject({ id: user.id });
    expect(await authorizeCredentials({ email: 'ana@example.com', password: 'wrong password' }, req)).toBeNull();
    expect(await authorizeCredentials({ email: 'nobody@example.com', password: 'x' }, req)).toBeNull();
    // A password typed into the email field is not kept.
    expect(await authorizeCredentials({ email: 'hunter2-secret', password: 'x' }, req)).toBeNull();

    const rows = await events();
    expect(rows.map((r) => [r.action, r.actorUserId, r.targetId, r.workspaceId, r.ip, r.metadata])).toEqual([
      ['user.login', user.id, user.id, null, '203.0.113.9', { method: 'password' }],
      ['user.login_failed', null, user.id, null, '203.0.113.9', { method: 'password' }],
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/right password|wrong password|nobody|hunter2/);
  });

  it('still signs in when the audit log cannot be written', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await state.db
      .insert(schema.users)
      .values({ email: 'ana@example.com', name: 'Ana', passwordHash: await bcryptjs.hash('right password', 4) });
    await state.db.execute(`ALTER TABLE audit_events ADD CONSTRAINT no_logins CHECK (action <> 'user.login')` as never);
    expect(await authorizeCredentials({ email: 'ana@example.com', password: 'right password' }, request('/x'))).not.toBeNull();
  });
});

describe('GET /api/audit', () => {
  beforeEach(async () => {
    await freshDatabase();
  });

  async function seed(workspaceId: string | null, action: string, at: string, metadata: Record<string, unknown> = {}) {
    await state.db.insert(schema.auditEvents).values({ workspaceId, actorType: 'system', action, metadata, createdAt: new Date(at) });
  }

  async function get(query = '', headers: Record<string, string> = {}) {
    return auditApi.GET(request(`/api/audit${query}`, { headers }));
  }

  it('is for workspace admins, and shows only their workspace', async () => {
    const other = await addWorkspace();
    await seed(WS, 'scenario.create', '2026-11-01T10:00:00Z');
    await seed(other.id, 'scenario.delete', '2026-11-01T11:00:00Z');
    await seed(null, 'user.login', '2026-11-01T12:00:00Z');

    await signInAs('member', { [WS]: 'editor' });
    expect((await get()).status).toBe(403);

    await signInAs('member', { [WS]: 'admin' });
    const res = await get();
    expect(res.status).toBe(200);
    expect((await res.json()).events.map((e: { action: string }) => e.action)).toEqual(['scenario.create']);
    // Account events are for platform admins only.
    expect((await get('?scope=platform')).status).toBe(403);
  });

  it('gives platform admins account events with ?scope=platform', async () => {
    await seed(WS, 'scenario.create', '2026-11-01T10:00:00Z');
    await seed(null, 'user.login', '2026-11-01T12:00:00Z');
    await signInAs('admin');
    const body = await (await get('?scope=platform')).json();
    expect(body.events.map((e: { action: string }) => e.action)).toEqual(['user.login']);
  });

  it('filters by category, exact action and dates, and pages without gaps or repeats', async () => {
    await signInAs('member', { [WS]: 'admin' });
    for (let i = 0; i < 5; i++) await seed(WS, 'run.started', `2026-11-0${i + 1}T10:00:00Z`, { n: i });
    await seed(WS, 'scenario.update', '2026-11-03T12:00:00Z');
    // Same instant as another event: the id breaks the tie.
    await seed(WS, 'run.failed', '2026-11-03T10:00:00Z');

    const actions = async (q: string) => (await (await get(q)).json()).events.map((e: { action: string }) => e.action);
    expect(await actions('?action=run')).toHaveLength(6);
    expect(await actions('?action=run.failed')).toEqual(['run.failed']);
    expect(await actions('?action=run%25')).toEqual([]); // no wildcards from the caller
    expect((await actions('?from=2026-11-03&to=2026-11-03')).sort()).toEqual(['run.failed', 'run.started', 'scenario.update']);
    expect((await get('?from=yesterday')).status).toBe(400);

    const seen: string[] = [];
    let before: string | null = null;
    for (let page = 0; page < 10; page++) {
      const body: { events: Array<{ id: string }>; nextBefore: string | null } = await (await get(`?limit=2${before ? `&before=${before}` : ''}`)).json();
      seen.push(...body.events.map((e) => e.id));
      before = body.nextBefore;
      if (!before) break;
    }
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
  });

  it('filters by actor and target, and refuses malformed ids and foreign cursors', async () => {
    const admin = await signInAs('member', { [WS]: 'admin' });
    const other = await addWorkspace();
    await state.db.insert(schema.auditEvents).values([
      { workspaceId: WS, actorType: 'user', actorUserId: admin.id, action: 'scenario.create', targetId: 't1', createdAt: new Date('2026-11-02T00:00:00Z') },
      { workspaceId: WS, actorType: 'system', action: 'run.failed', targetId: 't2', createdAt: new Date('2026-11-03T00:00:00Z') },
    ]);
    const [foreign] = await state.db
      .insert(schema.auditEvents)
      .values({ workspaceId: other.id, actorType: 'system', action: 'run.failed', createdAt: new Date('2026-11-05T00:00:00Z') })
      .returning();
    const actions = async (q: string) => (await (await get(q)).json()).events.map((e: { action: string }) => e.action);

    expect(await actions(`?actor=${admin.id}`)).toEqual(['scenario.create']);
    expect(await actions('?target=t2')).toEqual(['run.failed']);
    expect(await actions('?limit=')).toHaveLength(2);
    expect((await get('?actor=alice@example.com')).status).toBe(400);
    expect((await get('?before=bad')).status).toBe(400);
    // Another workspace's event id says nothing about this log.
    expect(await actions(`?before=${foreign.id}`)).toEqual([]);
  });

  it('exports CSV that spreadsheets will not run as formulas', async () => {
    await signInAs('member', { [WS]: 'admin' });
    await state.db.insert(schema.auditEvents).values({
      workspaceId: WS, actorType: 'system', action: 'scenario.create', targetId: '=HYPERLINK("http://evil")', ip: '+1-2', createdAt: new Date('2026-11-01T10:00:00Z'),
    });
    const res = await get('?format=csv');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/csv');
    expect(res.headers.get('content-disposition')).toContain('qualyx-audit-default.csv');
    const [header, line] = (await res.text()).trim().split('\r\n');
    expect(header).toBe('time,action,actor_type,actor_user_id,actor_email,target_type,target_id,ip,details');
    expect(line).toBe(`2026-11-01T10:00:00.000Z,scenario.create,system,,,,"'=HYPERLINK(""http://evil"")",'+1-2,{}`);
  });

  it('exports every event, reading in batches', async () => {
    const { auditCsvStream } = await import('@/lib/audit-query');
    for (let i = 0; i < 5; i++) await seed(WS, `run.e${i}`, `2026-11-0${i + 1}T10:00:00Z`);
    await seed(null, 'user.login', '2026-11-01T10:00:00Z');
    const text = await new Response(auditCsvStream({ workspaceId: WS }, 2)).text();
    const lines = text.trim().split('\r\n');
    expect(lines).toHaveLength(6);
    expect(lines.slice(1).map((l) => l.split(',')[1])).toEqual(['run.e4', 'run.e3', 'run.e2', 'run.e1', 'run.e0']);
  });

  it('names the actor with their email', async () => {
    const admin = await signInAs('member', { [WS]: 'admin' });
    await state.db.insert(schema.auditEvents).values({ workspaceId: WS, actorType: 'user', actorUserId: admin.id, action: 'scenario.create' });
    const [event] = (await (await get()).json()).events;
    expect(event).toMatchObject({ actorEmail: admin.email, actorName: admin.name });
  });
});

describe('scheduled and system runs', () => {
  beforeEach(async () => {
    await freshDatabase();
  });

  it('are logged in their workspace without a user', async () => {
    const other = await addWorkspace();
    const sc = await addScenario(other.id);
    await state.db.insert(schema.runs).values({ workspaceId: other.id, scenarioId: sc.id, triggeredBy: 'schedule' });
    const [row] = await state.db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.workspaceId, other.id), eq(schema.auditEvents.action, 'run.started')));
    expect(row).toMatchObject({ actorType: 'schedule', actorUserId: null });
  });
});
