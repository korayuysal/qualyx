import { describe, it, expect, vi, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { encryptSecret, schema, JOB_RUN_SCENARIO } from '@qualyx/core';
import { WS, boss, freshDatabase, request, signInAs, state } from '../helpers';

vi.mock('@/lib/db', async () => (await import('../helpers')).dbModule);
vi.mock('@/lib/auth', async () => (await import('../helpers')).authModule);
vi.mock('pg-boss', async () => (await import('../helpers')).pgBossModule);

const flows = await import('@/app/api/v1/qa/flows/route');
const mcp = await import('@/app/api/v1/mcp/route');

async function scenario(id: string) {
  const [row] = await state.db.select().from(schema.scenarios).where(eq(schema.scenarios.id, id));
  return row;
}

async function addIntegration(type: 'mailosaur' | 'webhook', isDefault: boolean) {
  const [row] = await state.db
    .insert(schema.integrations)
    .values({ workspaceId: WS, type, name: type, isDefault, configEncrypted: encryptSecret('{}', undefined, `x:${type}`) })
    .returning();
  return row;
}

function callTool(name: string, args: Record<string, unknown>) {
  return mcp.POST(request('/api/v1/mcp', { body: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } } }));
}

describe('POST /api/v1/qa/flows', () => {
  beforeEach(async () => {
    await freshDatabase();
    await signInAs();
  });

  it('turns test data on for a checkout brief and keeps payments guarded', async () => {
    const res = await flows.POST(request('/api/v1/qa/flows', { body: { brief: 'Add a shirt to the cart and check out on https://shop.example.com' } }));

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.flow).toMatchObject({ url: 'https://shop.example.com', test_data: true, payment_test_mode: false });
    expect(await scenario(body.scenario_id)).toMatchObject({ testDataEnabled: true, paymentTestMode: false });
  });

  it('lets the caller override the suggestion', async () => {
    const res = await flows.POST(
      request('/api/v1/qa/flows', {
        body: { brief: 'Check out on https://shop.example.com', test_data: false, payment_test_mode: true },
      }),
    );
    expect(await scenario((await res.json()).scenario_id)).toMatchObject({ testDataEnabled: false, paymentTestMode: true });
  });

  it('never picks the Mailosaur inbox as a notification channel', async () => {
    await addIntegration('mailosaur', true);
    const webhook = await addIntegration('webhook', true);

    const res = await flows.POST(request('/api/v1/qa/flows', { body: { brief: 'Open https://shop.example.com' } }));

    expect((await res.json()).flow.notification_channel_ids).toEqual([webhook.id]);
  });

  it('queues a run right away when asked', async () => {
    const res = await flows.POST(
      request('/api/v1/qa/flows', { body: { brief: 'Open https://shop.example.com', run_now: true, external_ref: 'PR-9' } }),
    );
    const body = await res.json();

    expect(body.run_id).toBeTruthy();
    expect(boss.sent).toHaveLength(1);
    expect(boss.sent[0]).toMatchObject({
      name: JOB_RUN_SCENARIO,
      data: { runId: body.run_id, scenarioId: body.scenario_id, externalRef: 'PR-9' },
      options: { id: body.run_id },
    });
  });

  it('saves the scenario but fails the run when the job cannot be queued', async () => {
    boss.failSend = true;
    const res = await flows.POST(request('/api/v1/qa/flows', { body: { brief: 'Open https://shop.example.com', run_now: true } }));

    expect(res.status).toBe(503);
    const [run] = await state.db.select().from(schema.runs);
    expect(run.status).toBe('failed');
    expect(await state.db.select().from(schema.scenarios)).toHaveLength(1);
  });

  it('refuses a brief without a URL, a bad schedule and a callback that is not a web URL', async () => {
    const noUrl = await flows.POST(request('/api/v1/qa/flows', { body: { brief: 'Check the home page' } }));
    expect(noUrl.status).toBe(400);

    const badSchedule = await flows.POST(
      request('/api/v1/qa/flows', { body: { brief: 'Open https://shop.example.com', schedule_text: 'whenever it rains' } }),
    );
    expect(badSchedule.status).toBe(400);

    const badCallback = await flows.POST(
      request('/api/v1/qa/flows', { body: { brief: 'Open https://shop.example.com', callback_url: 'ftp://ci.example.com/hook' } }),
    );
    expect(badCallback.status).toBe(400);
    expect(await state.db.select().from(schema.scenarios)).toEqual([]);
  });

  it('creates a schedule from the brief', async () => {
    const res = await flows.POST(
      request('/api/v1/qa/flows', { body: { brief: 'Open https://shop.example.com every weekday at 9am' } }),
    );
    const body = await res.json();
    expect(body.flow.schedule.cron_expression).toBe('0 9 * * 1-5');
    const [sched] = await state.db.select().from(schema.schedules);
    expect(sched).toMatchObject({ scenarioId: body.scenario_id, enabled: true });
  });
});

describe('MCP qualyx.create_qa_flow', () => {
  beforeEach(async () => {
    await freshDatabase();
    await signInAs();
  });

  it('needs authentication', async () => {
    const { state: s } = await import('../helpers');
    s.session = null;
    expect((await callTool('qualyx.create_qa_flow', { brief: 'x' })).status).toBe(401);
  });

  it('stores the test data suggestion for a booking brief', async () => {
    const res = await callTool('qualyx.create_qa_flow', { brief: 'Book a flight for 2 passengers on https://air.example.com' });
    const body = await res.json();
    const result = JSON.parse(body.result.content[0].text);

    expect(await scenario(result.scenario_id)).toMatchObject({ testDataEnabled: true, paymentTestMode: false });
  });

  it('takes test_data and payment_test_mode arguments', async () => {
    const res = await callTool('qualyx.create_qa_flow', {
      brief: 'Book a flight on https://air.example.com',
      test_data: false,
      payment_test_mode: true,
    });
    const result = JSON.parse((await res.json()).result.content[0].text);
    expect(await scenario(result.scenario_id)).toMatchObject({ testDataEnabled: false, paymentTestMode: true });
  });

  it('lists the switches in the tool schema', async () => {
    const res = await mcp.POST(request('/api/v1/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } }));
    const tools = (await res.json()).result.tools as Array<{ name: string; inputSchema: { properties: object } }>;
    const create = tools.find((t) => t.name === 'qualyx.create_qa_flow');
    expect(Object.keys(create!.inputSchema.properties)).toEqual(expect.arrayContaining(['test_data', 'payment_test_mode']));
  });

  it('answers a missing brief with a JSON-RPC error', async () => {
    const body = await (await callTool('qualyx.create_qa_flow', {})).json();
    expect(body.error).toMatchObject({ code: -32602 });
  });
});
