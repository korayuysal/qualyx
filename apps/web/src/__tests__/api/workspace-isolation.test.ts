import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { schema, type WorkspaceRole } from '@qualyx/core';
import { WS, addWorkspace, boss, freshDatabase, params, request, signInAs, state } from '../helpers';

vi.mock('@/lib/db', async () => (await import('../helpers')).dbModule);
vi.mock('@/lib/auth', async () => (await import('../helpers')).authModule);
vi.mock('pg-boss', async () => (await import('../helpers')).pgBossModule);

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
const report = await import('@/app/api/runs/[id]/report/route');
const stream = await import('@/app/api/runs/[id]/stream/route');
const qaRuns = await import('@/app/api/v1/qa/runs/route');
const qaRun = await import('@/app/api/v1/qa/runs/[id]/route');
const screenshot = await import('@/app/api/v1/qa/runs/[id]/screenshots/[file]/route');
const flows = await import('@/app/api/v1/qa/flows/route');
const compile = await import('@/app/api/v1/qa/flows/compile/route');
const mcp = await import('@/app/api/v1/mcp/route');
const invites = await import('@/app/api/workspaces/invites/route');

/** One of each kind of row, in the given workspace. */
async function seed(workspaceId: string, label: string, channelEnabled = true) {
  const [sc] = await state.db
    .insert(schema.scenarios)
    .values({ workspaceId, name: `${label} checkout`, prompt: 'Buy a shirt', url: 'https://shop.example.com' })
    .returning();
  const [run] = await state.db
    .insert(schema.runs)
    .values({ workspaceId, scenarioId: sc.id, status: 'running' })
    .returning();
  const [sched] = await state.db
    .insert(schema.schedules)
    .values({ workspaceId, scenarioId: sc.id, cronExpression: '0 9 * * *', humanSchedule: 'daily' })
    .returning();
  const [channel] = await state.db
    .insert(schema.integrations)
    .values({ workspaceId, type: 'webhook', name: `${label} hook`, configEncrypted: 'x', enabled: channelEnabled })
    .returning();
  // A scenario without runs or schedules, which can be deleted.
  const [spare] = await state.db
    .insert(schema.scenarios)
    .values({ workspaceId, name: `${label} spare`, prompt: 'Open the page', url: 'https://shop.example.com' })
    .returning();
  return { scenario: sc.id, run: run.id, schedule: sched.id, integration: channel.id, spare: spare.id };
}

function callMcp(name: string, args: Record<string, unknown>) {
  return mcp.POST(request('/api/v1/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } }));
}

describe('workspace isolation', () => {
  let mine: Awaited<ReturnType<typeof seed>>;
  let theirs: Awaited<ReturnType<typeof seed>>;

  beforeEach(async () => {
    await freshDatabase();
    const other = await addWorkspace();
    mine = await seed(WS, 'Mine');
    theirs = await seed(other.id, 'Theirs');
    // Admin of their own workspace, but not a platform admin: the strongest role that must still not reach across.
    await signInAs('member', { [WS]: 'admin' });
  });

  it('lists only rows of the current workspace', async () => {
    const ids = async (res: Response) => {
      expect(res.status).toBe(200);
      const text = JSON.stringify(await res.json());
      expect(text).not.toContain('"error"');
      return text;
    };
    const lists = [
      await ids(await scenarios.GET(request('/api/scenarios'))),
      await ids(await schedules.GET(request('/api/schedules'))),
      await ids(await integrations.GET(request('/api/integrations'))),
      await ids(await qaRuns.GET(request('/api/v1/qa/runs'))),
      await ids(await flows.GET(request('/api/v1/qa/flows'))),
      await ids(await callMcp('qualyx.list_recent_runs', {})),
      await ids(await callMcp('qualyx.list_integrations', {})),
    ];
    for (const list of lists) {
      expect(list).not.toContain(theirs.scenario);
      expect(list).not.toContain(theirs.run);
      expect(list).not.toContain(theirs.integration);
      expect(list).not.toContain('Theirs');
    }
    const [scenarioList, scheduleList, integrationList, runList, flowList, mcpRuns, mcpChannels] = lists;
    expect(scenarioList).toContain(mine.scenario);
    expect(scheduleList).toContain(mine.schedule);
    expect(integrationList).toContain(mine.integration);
    expect(runList).toContain(mine.run);
    expect(flowList).toContain(mine.scenario);
    expect(mcpRuns).toContain(mine.run);
    expect(mcpChannels).toContain(mine.integration);
  });

  it("answers 404 for another workspace's ids and changes nothing", async () => {
    const id = (v: string) => params({ id: v });
    const responses = [
      await scenario.GET(request('/x'), id(theirs.scenario)),
      await scenario.PATCH(request('/x', { method: 'PATCH', body: { name: 'hijacked' } }), id(theirs.scenario)),
      await scenario.DELETE(request('/x', { method: 'DELETE' }), id(theirs.scenario)),
      await schedule.GET(request('/x'), id(theirs.schedule)),
      await schedule.PATCH(request('/x', { method: 'PATCH', body: { enabled: false } }), id(theirs.schedule)),
      await schedule.DELETE(request('/x', { method: 'DELETE' }), id(theirs.schedule)),
      await integration.GET(request('/x'), id(theirs.integration)),
      await integration.PATCH(request('/x', { method: 'PATCH', body: { enabled: false } }), id(theirs.integration)),
      await integration.DELETE(request('/x', { method: 'DELETE' }), id(theirs.integration)),
      await integrationTest.POST(request('/x', { body: {} }), id(theirs.integration)),
      await runs.POST(request('/api/runs', { body: { scenarioId: theirs.scenario } })),
      await schedules.POST(request('/api/schedules', { body: { scenarioId: theirs.scenario, cronExpression: '0 9 * * *' } })),
      await cancel.POST(request('/x', { body: {} }), id(theirs.run)),
      await notify.POST(request('/x', { body: { integrationId: mine.integration } }), id(theirs.run)),
      await notify.POST(request('/x', { body: { integrationId: theirs.integration } }), id(mine.run)),
      await report.GET(request('/x'), id(theirs.run)),
      await stream.GET(request('/x'), id(theirs.run)),
      await qaRun.GET(request('/x'), params({ id: theirs.run })),
    ];
    expect(responses.map((r) => r.status)).toEqual(responses.map(() => 404));

    const [sc] = await state.db.select().from(schema.scenarios).where(eq(schema.scenarios.id, theirs.scenario));
    expect(sc.name).toBe('Theirs checkout');
    const [sched] = await state.db.select().from(schema.schedules).where(eq(schema.schedules.id, theirs.schedule));
    expect(sched.enabled).toBe(true);
    const [channel] = await state.db.select().from(schema.integrations).where(eq(schema.integrations.id, theirs.integration));
    expect(channel.enabled).toBe(true);
    const [run] = await state.db.select().from(schema.runs).where(eq(schema.runs.id, theirs.run));
    expect(run.status).toBe('running');
    expect(boss.sent).toEqual([]);
  });

  it("does not serve another workspace's screenshots", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qualyx-shots-'));
    process.env.QUALYX_SCREENSHOTS_DIR = dir;
    try {
      for (const runId of [mine.run, theirs.run]) {
        fs.mkdirSync(path.join(dir, runId));
        fs.writeFileSync(path.join(dir, runId, 'a.png'), 'png');
      }
      expect((await screenshot.GET(request('/x'), params({ id: mine.run, file: 'a.png' }))).status).toBe(200);
      expect((await screenshot.GET(request('/x'), params({ id: theirs.run, file: 'a.png' }))).status).toBe(404);
    } finally {
      delete process.env.QUALYX_SCREENSHOTS_DIR;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps MCP tools inside the workspace', async () => {
    const reportRes = await (await callMcp('qualyx.get_qa_report', { run_id: theirs.run })).json();
    expect(reportRes.error?.message).toBe('Run not found');
    const scheduleRes = await (await callMcp('qualyx.schedule_qa_flow', { scenario_id: theirs.scenario, schedule: 'every day at 9am' })).json();
    expect(scheduleRes.error?.message).toBe('Scenario not found');
    const sendRes = await (await callMcp('qualyx.send_run_report', { run_id: mine.run, integration_id: theirs.integration })).json();
    expect(sendRes.error?.message).toBe('Run or integration not found');
  });

  it("suggests only this workspace's channels when compiling a brief", async () => {
    await state.db.update(schema.integrations).set({ isDefault: true });
    const res = await compile.POST(request('/x', { body: { brief: 'Check login at https://a.example and post to the webhook' } }));
    expect(res.status).toBe(200);
    expect((await res.json()).matchedChannelIds).toEqual([mine.integration]);
  });

  it('cleans up deleted channels only in its own workspace', async () => {
    // A stale reference from before channel ids were checked: deleting a channel elsewhere must not touch it.
    await state.db.update(schema.scenarios).set({ notificationChannelIds: [mine.integration] }).where(eq(schema.scenarios.id, theirs.scenario));
    await integration.DELETE(request('/x', { method: 'DELETE' }), params({ id: mine.integration }));
    const [sc] = await state.db.select().from(schema.scenarios).where(eq(schema.scenarios.id, theirs.scenario));
    expect(sc.notificationChannelIds).toEqual([mine.integration]);
  });

  it('creates rows in the current workspace', async () => {
    const res = await scenarios.POST(request('/api/scenarios', { body: { name: 'New', prompt: 'Log in', url: 'https://a.example' } }));
    expect(res.status).toBe(201);
    const { id } = await res.json();
    const [row] = await state.db.select().from(schema.scenarios).where(eq(schema.scenarios.id, id));
    expect(row.workspaceId).toBe(WS);

    const runRes = await runs.POST(request('/api/runs', { body: { scenarioId: id } }));
    const [run] = await state.db.select().from(schema.runs).where(eq(schema.runs.id, (await runRes.json()).runId));
    expect(run.workspaceId).toBe(WS);
  });
});

describe('workspace roles', () => {
  let ids: Awaited<ReturnType<typeof seed>>;

  beforeEach(async () => {
    await freshDatabase();
    // A disabled channel: re-sending a report answers 409 instead of reaching the network.
    ids = await seed(WS, 'Mine', false);
  });

  const mailosaur = { type: 'mailosaur', name: 'Inbox', config: { api_key: 'key-123456', server_id: 'abcd1234' } };
  // What each action needs, and the status it gets when allowed. Deletes come last.
  const ACTIONS: Array<[string, 'read' | 'run' | 'edit' | 'manage', number, () => Promise<Response>]> = [
    ['list scenarios', 'read', 200, () => scenarios.GET(request('/api/scenarios'))],
    ['read a report', 'read', 200, () => report.GET(request('/x?format=json'), params({ id: ids.run }))],
    ['list API runs', 'read', 200, () => qaRuns.GET(request('/x'))],
    ['re-send a report', 'run', 409, () => notify.POST(request('/x', { body: { integrationId: ids.integration } }), params({ id: ids.run }))],
    ['start a run', 'run', 201, () => runs.POST(request('/api/runs', { body: { scenarioId: ids.scenario } }))],
    ['cancel a run', 'run', 200, () => cancel.POST(request('/x', { body: {} }), params({ id: ids.run }))],
    ['create a scenario', 'edit', 201, () => scenarios.POST(request('/api/scenarios', { body: { name: 'N', prompt: 'p', url: 'https://a.example' } }))],
    ['change a scenario', 'edit', 200, () => scenario.PATCH(request('/x', { method: 'PATCH', body: { name: 'N' } }), params({ id: ids.scenario }))],
    ['add a schedule', 'edit', 201, () => schedules.POST(request('/x', { body: { scenarioId: ids.scenario, cronExpression: '0 9 * * *' } }))],
    ['pause a schedule', 'edit', 200, () => schedule.PATCH(request('/x', { method: 'PATCH', body: { enabled: false } }), params({ id: ids.schedule }))],
    ['create a flow over the API', 'edit', 201, () => flows.POST(request('/x', { body: { brief: 'Check login at https://a.example' } }))],
    ['start an API run', 'edit', 201, () => qaRuns.POST(request('/x', { body: { url: 'https://a.example', task_description: 'Check login' } }))],
    ['add a channel', 'manage', 201, () => integrations.POST(request('/api/integrations', { body: mailosaur }))],
    ['create an invite', 'manage', 201, () => invites.POST(request('/x', { body: { role: 'viewer' } }))],
    ['delete a schedule', 'edit', 200, () => schedule.DELETE(request('/x', { method: 'DELETE' }), params({ id: ids.schedule }))],
    ['delete a scenario', 'edit', 200, () => scenario.DELETE(request('/x', { method: 'DELETE' }), params({ id: ids.spare }))],
    ['remove a channel', 'manage', 200, () => integration.DELETE(request('/x', { method: 'DELETE' }), params({ id: ids.integration }))],
  ];
  const MCP_TOOLS: Array<[string, 'read' | 'run' | 'edit', () => Record<string, unknown>]> = [
    ['qualyx.list_recent_runs', 'read', () => ({})],
    ['qualyx.list_integrations', 'read', () => ({})],
    ['qualyx.get_qa_report', 'read', () => ({ run_id: ids.run })],
    ['qualyx.send_run_report', 'run', () => ({ run_id: ids.run, integration_id: ids.integration })],
    ['qualyx.create_qa_flow', 'edit', () => ({ brief: 'Check login at https://a.example' })],
    ['qualyx.run_qa_test', 'edit', () => ({ url: 'https://a.example', task_description: 'Check login' })],
    ['qualyx.schedule_qa_flow', 'edit', () => ({ scenario_id: ids.scenario, schedule: 'every day at 9am' })],
  ];
  const LEVEL = { viewer: 0, runner: 1, editor: 2, admin: 3, read: 0, run: 1, edit: 2, manage: 3 } as const;
  const ROLES: WorkspaceRole[] = ['viewer', 'runner', 'editor', 'admin'];

  for (const role of ROLES) {
    it(`${role}: allowed exactly what the role includes`, async () => {
      await signInAs('member', { [WS]: role });
      const got: Record<string, number> = {};
      const expected: Record<string, number> = {};
      for (const [name, needs, okStatus, call] of ACTIONS) {
        got[name] = (await call()).status;
        expected[name] = LEVEL[role] >= LEVEL[needs] ? okStatus : 403;
      }
      expect(got).toEqual(expected);
    });

    it(`${role}: MCP tools follow the same roles`, async () => {
      await signInAs('member', { [WS]: role });
      const denied: Record<string, boolean> = {};
      const expected: Record<string, boolean> = {};
      for (const [tool, needs, args] of MCP_TOOLS) {
        const body = await (await callMcp(tool, args())).json();
        denied[tool] = body.error?.code === -32003;
        expected[tool] = LEVEL[role] < LEVEL[needs];
      }
      expect(denied).toEqual(expected);
    });
  }

  it('tells the user which role stopped them', async () => {
    await signInAs('member', { [WS]: 'viewer' });
    const res = await runs.POST(request('/api/runs', { body: { scenarioId: ids.scenario } }));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('Your role in this workspace (viewer) cannot start or cancel runs');
  });

  it('lets a platform admin act as admin in a workspace they are not in', async () => {
    const other = await addWorkspace();
    const theirs = await seed(other.id, 'Theirs', false);
    await signInAs('admin', {});
    const header = { 'x-qualyx-workspace': other.id };
    expect((await runs.POST(request('/api/runs', { body: { scenarioId: theirs.scenario }, headers: header }))).status).toBe(201);
    expect((await invites.POST(request('/x', { body: { role: 'viewer' }, headers: header }))).status).toBe(201);
    expect((await integration.DELETE(request('/x', { method: 'DELETE', headers: header }), params({ id: theirs.integration }))).status).toBe(200);
  });
});

describe('links to one run', () => {
  let mine: Awaited<ReturnType<typeof seed>>;
  let other: { id: string };

  beforeEach(async () => {
    await freshDatabase();
    other = await addWorkspace();
    mine = await seed(other.id, 'Second');
  });

  it('open the run in its own workspace when the switcher points elsewhere', async () => {
    await signInAs('member', { [WS]: 'editor', [other.id]: 'runner' });
    const cookie = { cookie: `qualyx_workspace=${WS}` };
    expect((await report.GET(request('/x?format=json', { headers: cookie }), params({ id: mine.run }))).status).toBe(200);
    expect((await qaRun.GET(request('/x', { headers: cookie }), params({ id: mine.run }))).status).toBe(200);
    // ...with the role of that workspace.
    const res = await cancel.POST(request('/x', { body: {}, headers: cookie }), params({ id: mine.run }));
    expect(res.status).toBe(200);
  });

  it('still refuse runs of workspaces the user is not in, and a header that names another workspace', async () => {
    await signInAs('member', { [WS]: 'admin' });
    expect((await report.GET(request('/x?format=json'), params({ id: mine.run }))).status).toBe(404);
    await signInAs('member', { [WS]: 'admin', [other.id]: 'viewer' });
    const res = await report.GET(request('/x?format=json', { headers: { 'x-qualyx-workspace': 'default' } }), params({ id: mine.run }));
    expect(res.status).toBe(404);
  });
});

describe('notification channels', () => {
  beforeEach(async () => {
    await freshDatabase();
  });

  it("cannot point at another workspace's channels", async () => {
    const other = await addWorkspace();
    const mine = await seed(WS, 'Mine');
    const theirs = await seed(other.id, 'Theirs');
    await signInAs('member', { [WS]: 'editor' });
    const bad = [theirs.integration];
    const responses = [
      await scenarios.POST(request('/x', { body: { name: 'N', prompt: 'p', url: 'https://a.example', notificationChannelIds: bad } })),
      await scenario.PATCH(request('/x', { method: 'PATCH', body: { notificationChannelIds: bad } }), params({ id: mine.scenario })),
      await schedules.POST(request('/x', { body: { scenarioId: mine.scenario, cronExpression: '0 9 * * *', notificationChannelIds: bad } })),
      await flows.POST(request('/x', { body: { brief: 'Check login at https://a.example', notification_channel_ids: bad } })),
      await qaRuns.POST(request('/x', { body: { url: 'https://a.example', task_description: 'Check login', notification_channel_ids: bad } })),
    ];
    expect(responses.map((r) => r.status)).toEqual([400, 400, 400, 400, 400]);
    const mcpRes = await (await callMcp('qualyx.schedule_qa_flow', { scenario_id: mine.scenario, schedule: 'every day at 9am', notification_channel_ids: bad })).json();
    expect(mcpRes.error?.code).toBe(-32602);

    const ok = await scenarios.POST(request('/x', { body: { name: 'N', prompt: 'p', url: 'https://a.example', notificationChannelIds: [mine.integration] } }));
    expect(ok.status).toBe(201);
  });
});

describe('the switcher cookie', () => {
  it('is ignored when it is not valid percent-encoding', async () => {
    await freshDatabase();
    await signInAs('member', { [WS]: 'viewer' });
    const res = await scenarios.GET(request('/api/scenarios', { headers: { cookie: 'qualyx_workspace=%E0%A4%A' } }));
    expect(res.status).toBe(200);
  });
});
