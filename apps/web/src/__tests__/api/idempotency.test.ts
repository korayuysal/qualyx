import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { schema } from '@qualyx/core';
import { addWorkspace, boss, freshDatabase, request, state } from '../helpers';

vi.mock('@/lib/db', async () => (await import('../helpers')).dbModule);
vi.mock('@/lib/auth', async () => (await import('../helpers')).authModule);
vi.mock('pg-boss', async () => (await import('../helpers')).pgBossModule);

const qaRuns = await import('@/app/api/v1/qa/runs/route');

const API_KEY = 'idem-key-0123456789';
const brief = { url: 'https://www.blue-style.cz', task_description: 'Open the home page and check the menu' };
const post = (body: unknown, headers: Record<string, string> = {}) =>
  qaRuns.POST(request('/api/v1/qa/runs', { body, headers: { authorization: `Bearer ${API_KEY}`, ...headers } }));

describe('Idempotency-Key on POST /api/v1/qa/runs', () => {
  beforeEach(async () => {
    await freshDatabase();
    boss.queues.add('run-scenario');
    process.env.QUALYX_API_KEY = API_KEY;
  });
  afterEach(() => {
    delete process.env.QUALYX_API_KEY;
  });

  it('returns the first run for a retried request instead of starting another', async () => {
    const first = await post(brief, { 'idempotency-key': 'ci-build-981' });
    expect(first.status).toBe(201);
    const created = await first.json();

    const again = await post(brief, { 'idempotency-key': 'ci-build-981' });
    expect(again.status).toBe(200);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect((await again.json()).run_id).toBe(created.run_id);

    expect(await state.db.select().from(schema.runs)).toHaveLength(1);
    expect(boss.sent).toHaveLength(1);
  });

  it('gives a retry sent at the same moment the same run, even when it took the last slot', async () => {
    await state.db.update(schema.workspaces).set({ maxConcurrentRuns: 1 });
    const [a, b] = await Promise.all([
      post(brief, { 'idempotency-key': 'same-moment' }),
      post(brief, { 'idempotency-key': 'same-moment' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect((await a.json()).run_id).toBe((await b.json()).run_id);
    expect(await state.db.select().from(schema.runs)).toHaveLength(1);
  });

  it('matches the same body in another key order', async () => {
    const first = await post({ url: brief.url, task_description: brief.task_description }, { 'idempotency-key': 'k2' });
    const again = await post({ task_description: brief.task_description, url: brief.url }, { 'idempotency-key': 'k2' });
    expect(again.status).toBe(200);
    expect((await again.json()).run_id).toBe((await first.json()).run_id);
  });

  it('refuses the same key for a different request', async () => {
    await post(brief, { 'idempotency-key': 'k1' });
    const res = await post({ ...brief, task_description: 'Something else entirely' }, { 'idempotency-key': 'k1' });
    expect(res.status).toBe(422);
    expect(await state.db.select().from(schema.runs)).toHaveLength(1);
  });

  it('keeps keys per workspace and forgets them after 24 hours', async () => {
    const other = await addWorkspace('Blue Style');
    await post(brief, { 'idempotency-key': 'k1' });
    expect((await post(brief, { 'idempotency-key': 'k1', 'x-qualyx-workspace': other.slug })).status).toBe(201);

    await state.db.update(schema.idempotencyKeys).set({ createdAt: new Date(Date.now() - 25 * 3600_000) });
    expect((await post(brief, { 'idempotency-key': 'k1' })).status).toBe(201);
    expect(await state.db.select().from(schema.runs)).toHaveLength(3);
  });

  it('starts a run per request without a key, and checks the key format', async () => {
    expect((await post(brief)).status).toBe(201);
    expect((await post(brief)).status).toBe(201);
    expect((await post(brief, { 'idempotency-key': ' ' })).status).toBe(400);
    expect((await post(brief, { 'idempotency-key': 'x'.repeat(201) })).status).toBe(400);
    expect(await state.db.select().from(schema.runs)).toHaveLength(2);
  });
});
