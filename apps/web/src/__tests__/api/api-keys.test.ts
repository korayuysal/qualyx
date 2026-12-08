import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { hashApiKey, schema, type WorkspaceRole } from '@qualyx/core';
import { WS, addWorkspace, boss, freshDatabase, params, request, signInAs, state } from '../helpers';

vi.mock('@/lib/db', async () => (await import('../helpers')).dbModule);
vi.mock('@/lib/auth', async () => (await import('../helpers')).authModule);
vi.mock('pg-boss', async () => (await import('../helpers')).pgBossModule);

const keys = await import('@/app/api/workspaces/api-keys/route');
const keyRoute = await import('@/app/api/workspaces/api-keys/[id]/route');
const workspaces = await import('@/app/api/workspaces/route');
const scenarios = await import('@/app/api/scenarios/route');
const qaRuns = await import('@/app/api/v1/qa/runs/route');
const qaRun = await import('@/app/api/v1/qa/runs/[id]/route');

const brief = { url: 'https://www.blue-style.cz', task_description: 'Open the home page and check the menu works' };
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

/** Create a key through the route, as a signed-in admin of `workspaceId`. */
async function createKey(role: WorkspaceRole, workspaceId = WS, extra: Record<string, unknown> = {}) {
  const res = await keys.POST(
    request('/api/workspaces/api-keys', {
      body: { name: `${role} key`, role, ...extra },
      headers: { 'x-qualyx-workspace': workspaceId },
    }),
  );
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; key: string; prefix: string; role: string };
}

async function addScenario(workspaceId: string, name: string) {
  await state.db.insert(schema.scenarios).values({ workspaceId, name, prompt: 'p', url: 'https://a.example' });
}

async function scenarioNames(headers: Record<string, string>) {
  const res = await scenarios.GET(request('/api/scenarios', { headers }));
  return { status: res.status, names: res.ok ? ((await res.json()) as { name: string }[]).map((s) => s.name) : [] };
}

describe('workspace API keys', () => {
  let other: { id: string; slug: string };

  beforeEach(async () => {
    await freshDatabase();
    boss.queues.add('run-scenario');
    other = await addWorkspace('Blue Style');
    await addScenario(WS, 'default scenario');
    await addScenario(other.id, 'blue style scenario');
    await signInAs('member', { [WS]: 'admin', [other.id]: 'admin' });
  });

  afterEach(() => {
    delete process.env.QUALYX_API_KEY;
  });

  it('shows a new key once and stores only its hash', async () => {
    const created = await createKey('runner');

    expect(created.key).toMatch(/^qx_[A-Za-z0-9_-]{43}$/);
    expect(created.key.startsWith(created.prefix)).toBe(true);
    const [row] = await state.db.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, created.id));
    expect(row.keyHash).toBe(hashApiKey(created.key));
    expect(JSON.stringify(row)).not.toContain(created.key);

    const list = await (await keys.GET(request('/api/workspaces/api-keys'))).json();
    expect(list).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain(created.key);

    const events = await state.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'api_key.create'));
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(created.key);
  });

  it('only works in its own workspace, whatever header is sent', async () => {
    const { key } = await createKey('admin', other.id);

    expect(await scenarioNames(bearer(key))).toEqual({ status: 200, names: ['blue style scenario'] });
    expect((await scenarioNames({ ...bearer(key), 'x-qualyx-workspace': 'default' })).status).toBe(404);
    expect((await scenarioNames({ 'x-api-key': key })).names).toEqual(['blue style scenario']);

    const listed = await (await workspaces.GET(request('/api/workspaces', { headers: bearer(key) }))).json();
    expect(listed.isPlatformAdmin).toBe(false);
    expect(listed.workspaces.map((w: { id: string }) => w.id)).toEqual([other.id]);
  });

  it('acts with its own role', async () => {
    const viewer = await createKey('viewer');
    const editor = await createKey('editor');

    expect((await qaRuns.POST(request('/api/v1/qa/runs', { body: brief, headers: bearer(viewer.key) }))).status).toBe(403);
    expect((await qaRuns.GET(request('/api/v1/qa/runs', { headers: bearer(viewer.key) }))).status).toBe(200);

    const res = await qaRuns.POST(request('/api/v1/qa/runs', { body: brief, headers: bearer(editor.key) }));
    expect(res.status).toBe(201);
    const { run_id } = await res.json();
    expect(boss.sent).toHaveLength(1);

    // The audit log names the key that acted.
    const [created] = await state.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'scenario.create'));
    expect(created.actorType).toBe('api_key');
    expect(created.metadata).toMatchObject({ apiKeyId: editor.id });

    // A run is readable by keys of its workspace only.
    expect((await qaRun.GET(request(`/x`, { headers: bearer(viewer.key) }), params({ id: run_id }))).status).toBe(200);
    const outsider = await createKey('admin', other.id);
    expect((await qaRun.GET(request(`/x`, { headers: bearer(outsider.key) }), params({ id: run_id }))).status).toBe(404);
  });

  it('records when a key was last used', async () => {
    const { id, key } = await createKey('viewer');
    await scenarioNames(bearer(key));
    const [row] = await state.db.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, id));
    expect(row.lastUsedAt).toBeInstanceOf(Date);
  });

  it('stops a revoked or expired key at once, even next to a valid session', async () => {
    const revoked = await createKey('viewer');
    const expired = await createKey('viewer');
    await state.db
      .update(schema.apiKeys)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.apiKeys.id, expired.id));

    const res = await keyRoute.DELETE(request('/x', { method: 'DELETE' }), params({ id: revoked.id }));
    expect(res.status).toBe(200);
    expect((await keyRoute.DELETE(request('/x', { method: 'DELETE' }), params({ id: revoked.id }))).status).toBe(404);

    // The session of the signed-in admin is still set: a bad key must not fall back to it.
    expect((await scenarioNames(bearer(revoked.key))).status).toBe(401);
    expect((await scenarioNames(bearer(expired.key))).status).toBe(401);
    expect((await scenarioNames(bearer(`qx_${'A'.repeat(43)}`))).status).toBe(401);
    // A truncated or mangled key is refused too, not read as no key at all.
    expect((await scenarioNames(bearer(revoked.key.slice(0, 20)))).status).toBe(401);
    expect((await scenarioNames({ 'x-api-key': 'qx_abc' })).status).toBe(401);

    const events = await state.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'api_key.revoke'));
    expect(events).toHaveLength(1);
  });

  it('cannot make keys, workspaces or reach other workspaces', async () => {
    const { key } = await createKey('admin');
    const asKey = (body: unknown) => request('/x', { body, headers: bearer(key) });

    expect((await keys.POST(asKey({ name: 'more', role: 'admin' }))).status).toBe(403);
    expect((await keys.GET(request('/x', { headers: bearer(key) }))).status).toBe(403);
    expect((await workspaces.POST(asKey({ name: 'Mine now' }))).status).toBe(403);
  });

  it('is managed by workspace admins of that workspace only', async () => {
    const created = await createKey('runner');

    await signInAs('member', { [WS]: 'editor' });
    expect((await keys.POST(request('/x', { body: { name: 'k', role: 'viewer' } }))).status).toBe(403);
    expect((await keyRoute.DELETE(request('/x', { method: 'DELETE' }), params({ id: created.id }))).status).toBe(403);

    await signInAs('member', { [other.id]: 'admin' });
    expect((await keyRoute.DELETE(request('/x', { method: 'DELETE' }), params({ id: created.id }))).status).toBe(404);
    expect((await scenarioNames(bearer(created.key))).status).toBe(200);
  });

  it('checks the name, role, expiry and number of keys', async () => {
    const post = (body: unknown) => keys.POST(request('/x', { body }));
    expect((await post({ name: '', role: 'viewer' })).status).toBe(400);
    expect((await post({ name: 'x'.repeat(81), role: 'viewer' })).status).toBe(400);
    expect((await post({ name: 'k', role: 'owner' })).status).toBe(400);
    expect((await post({ name: 'k', role: 'viewer', expires_in_days: 0 })).status).toBe(400);
    expect((await post({ name: 'k', role: 'viewer', expires_in_days: 2.5 })).status).toBe(400);

    const { id } = await createKey('viewer', WS, { expires_in_days: 30 });
    const [row] = await state.db.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, id));
    const days = (row.expiresAt!.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThanOrEqual(30);

    for (let i = 1; i < 20; i++) await createKey('viewer');
    expect((await post({ name: 'one too many', role: 'viewer' })).status).toBe(409);

    // Expired keys no longer count.
    await state.db.update(schema.apiKeys).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.apiKeys.id, id));
    expect((await post({ name: 'replacement', role: 'viewer' })).status).toBe(201);
  });

  it('keeps the server-wide key working as a platform admin', async () => {
    process.env.QUALYX_API_KEY = 'legacy-key-0123456789';
    const legacy = bearer('legacy-key-0123456789');
    expect((await scenarioNames({ ...legacy, 'x-qualyx-workspace': other.slug })).names).toEqual(['blue style scenario']);
    expect((await workspaces.POST(request('/x', { body: { name: 'Ops' }, headers: legacy }))).status).toBe(201);
  });
});

describe('API key rate limit', () => {
  beforeEach(async () => {
    await freshDatabase();
    (await import('@/lib/rate-limit')).resetRateLimits();
    await signInAs('member', { [WS]: 'admin' });
    process.env.QUALYX_API_RATE_LIMIT_PER_MINUTE = '3';
  });
  afterEach(() => {
    delete process.env.QUALYX_API_RATE_LIMIT_PER_MINUTE;
  });

  it('answers 429 with Retry-After past the limit, per key', async () => {
    const a = await createKey('viewer');
    const b = await createKey('viewer');
    for (let i = 0; i < 3; i++) expect((await scenarioNames(bearer(a.key))).status).toBe(200);

    const res = await scenarios.GET(request('/api/scenarios', { headers: bearer(a.key) }));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await qaRun.GET(request('/x', { headers: bearer(a.key) }), params({ id: crypto.randomUUID() }))).status).toBe(429);

    expect((await scenarioNames(bearer(b.key))).status).toBe(200);
    // Sessions are not limited here.
    expect((await scenarios.GET(request('/api/scenarios'))).status).toBe(200);
  });
});
