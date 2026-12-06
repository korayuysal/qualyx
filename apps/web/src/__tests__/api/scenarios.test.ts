import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { schema } from '@qualyx/core';
import { freshDatabase, params, request, signInAs, state } from '../helpers';

vi.mock('@/lib/db', async () => (await import('../helpers')).dbModule);
vi.mock('@/lib/auth', async () => (await import('../helpers')).authModule);

const scenarios = await import('@/app/api/scenarios/route');
const scenario = await import('@/app/api/scenarios/[id]/route');

async function row(id: string) {
  const [r] = await state.db.select().from(schema.scenarios).where(eq(schema.scenarios.id, id));
  return r;
}

describe('/api/scenarios', () => {
  beforeEach(async () => {
    await freshDatabase();
  });
  afterEach(() => {
    delete process.env.QUALYX_API_KEY;
  });

  it('rejects requests without a session or API key', async () => {
    expect((await scenarios.GET(request('/api/scenarios'))).status).toBe(401);
    expect((await scenarios.POST(request('/api/scenarios', { body: { prompt: 'x', url: 'https://a.example' } }))).status).toBe(401);
  });

  it('accepts the API key instead of a session', async () => {
    process.env.QUALYX_API_KEY = 'test-api-key-123';
    const res = await scenarios.GET(request('/api/scenarios', { headers: { authorization: 'Bearer test-api-key-123' } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  it('rejects a wrong API key', async () => {
    process.env.QUALYX_API_KEY = 'test-api-key-123';
    // Same length as the real key, so the constant-time comparison itself is what refuses it.
    const res = await scenarios.GET(request('/api/scenarios', { headers: { authorization: 'Bearer test-api-key-124' } }));
    expect(res.status).toBe(401);
  });

  it('creates a prompt scenario with the test data switches and records who made it', async () => {
    const user = await signInAs();
    const res = await scenarios.POST(
      request('/api/scenarios', {
        body: {
          prompt: 'Buy a shirt and check out',
          url: 'https://shop.example.com',
          severity: 'critical',
          stepsJson: ['Open the shop', 'Check out'],
          testDataEnabled: true,
          paymentTestMode: true,
        },
      }),
    );

    expect(res.status).toBe(201);
    const created = await row((await res.json()).id);
    expect(created).toMatchObject({
      prompt: 'Buy a shirt and check out',
      url: 'https://shop.example.com',
      severity: 'critical',
      stepsJson: ['Open the shop', 'Check out'],
      testDataEnabled: true,
      paymentTestMode: true,
      createdBy: user.id,
    });
    expect(created.name.length).toBeGreaterThan(0);
  });

  it('leaves test data and payments off unless asked', async () => {
    await signInAs();
    const res = await scenarios.POST(request('/api/scenarios', { body: { prompt: 'Open the home page', url: 'https://shop.example.com' } }));
    const created = await row((await res.json()).id);
    expect(created.testDataEnabled).toBe(false);
    expect(created.paymentTestMode).toBe(false);
    expect(created.severity).toBe('medium');
  });

  it('refuses both a prompt and YAML, bad YAML, and bad channel ids', async () => {
    await signInAs();
    const both = await scenarios.POST(request('/api/scenarios', { body: { prompt: 'x', yamlContent: 'a: 1', url: 'https://a.example' } }));
    expect(both.status).toBe(400);

    const badYaml = await scenarios.POST(request('/api/scenarios', { body: { name: 'Y', yamlContent: 'a: [1' } }));
    expect(badYaml.status).toBe(400);
    expect((await badYaml.json()).error).toMatch(/Invalid YAML/);

    const badChannels = await scenarios.POST(
      request('/api/scenarios', { body: { prompt: 'x', url: 'https://a.example', notificationChannelIds: ['nope'] } }),
    );
    expect(badChannels.status).toBe(400);
  });

  it('refuses a body that is not JSON', async () => {
    await signInAs();
    const res = await scenarios.POST(request('/api/scenarios', { body: '{not json' }));
    expect(res.status).toBe(400);
  });

  it('stores a YAML scenario', async () => {
    await signInAs();
    const yaml = 'organization:\n  name: Shop\napps: []\n';
    const res = await scenarios.POST(request('/api/scenarios', { body: { name: 'From YAML', yamlContent: yaml } }));
    expect(res.status).toBe(201);
    expect((await row((await res.json()).id)).yamlContent).toBe(yaml);
  });
});

describe('/api/scenarios/[id]', () => {
  let id: string;

  beforeEach(async () => {
    await freshDatabase();
    await signInAs();
    const res = await scenarios.POST(request('/api/scenarios', { body: { prompt: 'Book a flight', url: 'https://air.example.com' } }));
    id = (await res.json()).id;
  });

  it('returns a scenario by id', async () => {
    const res = await scenario.GET(request(`/api/scenarios/${id}`), params({ id }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id, url: 'https://air.example.com' });
  });

  it('returns 404 for unknown and malformed ids', async () => {
    expect((await scenario.GET(request('/x'), params({ id: 'not-a-uuid' }))).status).toBe(404);
    expect((await scenario.GET(request('/x'), params({ id: crypto.randomUUID() }))).status).toBe(404);
  });

  it('turns test data and payment test mode on and off', async () => {
    const on = await scenario.PATCH(
      request(`/api/scenarios/${id}`, { method: 'PATCH', body: { testDataEnabled: true, paymentTestMode: true } }),
      params({ id }),
    );
    expect(on.status).toBe(200);
    expect(await row(id)).toMatchObject({ testDataEnabled: true, paymentTestMode: true });

    await scenario.PATCH(request(`/api/scenarios/${id}`, { method: 'PATCH', body: { paymentTestMode: false } }), params({ id }));
    expect(await row(id)).toMatchObject({ testDataEnabled: true, paymentTestMode: false });
  });

  it('refuses a non-http URL', async () => {
    const res = await scenario.PATCH(
      request(`/api/scenarios/${id}`, { method: 'PATCH', body: { url: 'javascript:alert(1)' } }),
      params({ id }),
    );
    expect(res.status).toBe(400);
    expect((await row(id)).url).toBe('https://air.example.com');
  });

  it('deletes a scenario', async () => {
    const res = await scenario.DELETE(request(`/api/scenarios/${id}`, { method: 'DELETE' }), params({ id }));
    expect(res.status).toBeLessThan(300);
    expect(await row(id)).toBeUndefined();
  });
});
