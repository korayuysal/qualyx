import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { schema, JOB_RUN_SCENARIO } from '@qualyx/core';
import { WS, boss, freshDatabase, params, request, signInAs, state } from '../helpers';

vi.mock('@/lib/db', async () => (await import('../helpers')).dbModule);
vi.mock('@/lib/auth', async () => (await import('../helpers')).authModule);
vi.mock('pg-boss', async () => (await import('../helpers')).pgBossModule);

const qaRuns = await import('@/app/api/v1/qa/runs/route');
const qaRun = await import('@/app/api/v1/qa/runs/[id]/route');
const screenshot = await import('@/app/api/v1/qa/runs/[id]/screenshots/[file]/route');
const stream = await import('@/app/api/runs/[id]/stream/route');

const API_KEY = 'ci-key-0123456789';
const withKey = { authorization: `Bearer ${API_KEY}` };
const brief = { url: 'https://preview-42.example.com', task_description: 'Open the pricing page and check the Pro plan' };

describe('POST /api/v1/qa/runs (CI trigger)', () => {
  beforeEach(async () => {
    await freshDatabase();
    process.env.QUALYX_API_KEY = API_KEY;
  });
  afterEach(() => {
    delete process.env.QUALYX_API_KEY;
  });

  it('needs the API key', async () => {
    expect((await qaRuns.POST(request('/api/v1/qa/runs', { body: brief }))).status).toBe(401);
    expect((await qaRuns.POST(request('/api/v1/qa/runs', { body: brief, headers: { authorization: 'Bearer ci-key-0123456780' } }))).status).toBe(401);
  });

  it('creates a run, keeps the CI reference and callback, and queues it with the callback secret', async () => {
    const res = await qaRuns.POST(
      request('/api/v1/qa/runs', {
        headers: withKey,
        body: { ...brief, external_ref: 'PR-42', callback_url: 'https://ci.example.com/hook', callback_secret: 's3cret' },
      }),
    );

    expect(res.status).toBe(201);
    const { run_id } = await res.json();
    const [run] = await state.db.select().from(schema.runs);
    expect(run).toMatchObject({ id: run_id, triggeredBy: 'api', status: 'running' });
    expect(run.resultJson).toMatchObject({ _meta: { external_ref: 'PR-42', callback_url: 'https://ci.example.com/hook' } });
    // The secret goes to the worker with the job, never into the database.
    expect(JSON.stringify(run.resultJson)).not.toContain('s3cret');
    expect(boss.sent[0]).toMatchObject({
      name: JOB_RUN_SCENARIO,
      data: { runId: run_id, callbackUrl: 'https://ci.example.com/hook', callbackSecret: 's3cret', externalRef: 'PR-42' },
    });
  });

  it('refuses a callback that is not a web URL and a too-short task', async () => {
    const badCallback = await qaRuns.POST(request('/x', { headers: withKey, body: { ...brief, callback_url: 'file:///etc/passwd' } }));
    expect(badCallback.status).toBe(400);
    const shortTask = await qaRuns.POST(request('/x', { headers: withKey, body: { ...brief, task_description: 'x' } }));
    expect(shortTask.status).toBe(400);
    expect(await state.db.select().from(schema.runs)).toEqual([]);
  });

  it('answers 503 and fails the run when the job cannot be queued', async () => {
    boss.failSend = true;
    const res = await qaRuns.POST(request('/x', { headers: withKey, body: brief }));

    expect(res.status).toBe(503);
    const [run] = await state.db.select().from(schema.runs);
    expect(run.status).toBe('failed');
  });
});

describe('run status and screenshots', () => {
  let shotsRoot: string;

  beforeEach(async () => {
    await freshDatabase();
    shotsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qualyx-web-shots-'));
    process.env.QUALYX_SCREENSHOTS_DIR = shotsRoot;
  });
  afterEach(() => {
    delete process.env.QUALYX_SCREENSHOTS_DIR;
    fs.rmSync(shotsRoot, { recursive: true, force: true });
  });

  async function addRun() {
    const [scenario] = await state.db.insert(schema.scenarios).values({ workspaceId: WS, name: 'S', prompt: 'p', url: 'https://a.example' }).returning();
    const [run] = await state.db.insert(schema.runs).values({ workspaceId: WS, scenarioId: scenario.id }).returning();
    return run;
  }

  it('returns 404 for a malformed run id', async () => {
    await signInAs();
    expect((await qaRun.GET(request('/x'), params({ id: "1' or '1'='1" }))).status).toBe(404);
  });

  it('serves a run screenshot only to signed-in users', async () => {
    const run = await addRun();
    fs.mkdirSync(path.join(shotsRoot, run.id));
    fs.writeFileSync(path.join(shotsRoot, run.id, 'checkout.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    expect((await screenshot.GET(request('/x'), params({ id: run.id, file: 'checkout.png' }))).status).toBe(401);

    await signInAs();
    const res = await screenshot.GET(request('/x'), params({ id: run.id, file: 'checkout.png' }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
  });

  it('never serves files outside the run folder or files that are not images', async () => {
    await signInAs();
    const run = await addRun();
    fs.writeFileSync(path.join(shotsRoot, 'secret.png'), 'not for you');

    const traversal = await screenshot.GET(request('/x'), params({ id: run.id, file: '../secret.png' }));
    expect(traversal.status).toBe(404);
    const notImage = await screenshot.GET(request('/x'), params({ id: run.id, file: 'config.json' }));
    expect(notImage.status).toBe(400);
    const badRun = await screenshot.GET(request('/x'), params({ id: '..', file: 'secret.png' }));
    expect(badRun.status).toBe(404);
  });

  it('streams run status only to signed-in users', async () => {
    const run = await addRun();
    expect((await stream.GET(request(`/api/runs/${run.id}/stream`), params({ id: run.id }))).status).toBe(401);

    await signInAs();
    expect((await stream.GET(request('/x'), params({ id: 'nope' }))).status).toBe(404);

    const abort = new AbortController();
    const res = await stream.GET(new Request(`http://localhost/api/runs/${run.id}/stream`, { signal: abort.signal }), params({ id: run.id }));
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const reader = res.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain('event: run-status');
    expect(first).toContain('"status":"running"');
    abort.abort();
    await reader.cancel();
  });
});
