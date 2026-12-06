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
const mcp = await import('@/app/api/v1/mcp/route');
const invites = await import('@/app/api/workspaces/invites/route');

/** One of each kind of row, in the given workspace. */
async function seed(workspaceId: string, label: string) {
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
    .values({ workspaceId, type: 'webhook', name: `${label} hook`, configEncrypted: 'x' })
    .returning();
  return { scenario: sc.id, run: run.id, schedule: sched.id, integration: channel.id };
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
    const ids = async (res: Response) => JSON.stringify(await res.json());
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
    expect(lists[0]).toContain(mine.scenario);
    expect(lists[3]).toContain(mine.run);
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
    ids = await seed(WS, 'Mine');
  });

  // What each action needs; every role below it must get 403, every role at or above must not.
  const ACTIONS: Array<[string, 'read' | 'run' | 'edit' | 'manage', () => Promise<Response>]> = [
    ['list scenarios', 'read', () => scenarios.GET(request('/api/scenarios'))],
    ['read a report', 'read', () => report.GET(request('/x?format=json'), params({ id: ids.run }))],
    ['start a run', 'run', () => runs.POST(request('/api/runs', { body: { scenarioId: ids.scenario } }))],
    ['cancel a run', 'run', () => cancel.POST(request('/x', { body: {} }), params({ id: ids.run }))],
    ['create a scenario', 'edit', () => scenarios.POST(request('/api/scenarios', { body: { name: 'N', prompt: 'p', url: 'https://a.example' } }))],
    ['change a scenario', 'edit', () => scenario.PATCH(request('/x', { method: 'PATCH', body: { name: 'N' } }), params({ id: ids.scenario }))],
    ['pause a schedule', 'edit', () => schedule.PATCH(request('/x', { method: 'PATCH', body: { enabled: false } }), params({ id: ids.schedule }))],
    ['create a flow over the API', 'edit', () => flows.POST(request('/x', { body: { brief: 'Check login at https://a.example' } }))],
    ['add a channel', 'manage', () => integrations.POST(request('/api/integrations', { body: { type: 'webhook', name: 'W', config: { url: 'https://hooks.example.com/x' } } }))],
    ['remove a channel', 'manage', () => integration.DELETE(request('/x', { method: 'DELETE' }), params({ id: ids.integration }))],
    ['create an invite', 'manage', () => invites.POST(request('/x', { body: { role: 'viewer' } }))],
  ];
  const LEVEL = { viewer: 0, runner: 1, editor: 2, admin: 3, read: 0, run: 1, edit: 2, manage: 3 } as const;
  const ROLES: WorkspaceRole[] = ['viewer', 'runner', 'editor', 'admin'];

  for (const role of ROLES) {
    it(`${role}: allowed exactly what the role includes`, async () => {
      await signInAs('member', { [WS]: role });
      const outcome: Record<string, boolean> = {};
      const expected: Record<string, boolean> = {};
      for (const [name, needs, call] of ACTIONS) {
        const res = await call();
        expect(res.status, name).not.toBe(401);
        outcome[name] = res.status !== 403;
        expected[name] = LEVEL[role] >= LEVEL[needs];
      }
      expect(outcome).toEqual(expected);
    });
  }

  it('tells the user which role stopped them', async () => {
    await signInAs('member', { [WS]: 'viewer' });
    const res = await runs.POST(request('/api/runs', { body: { scenarioId: ids.scenario } }));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('Your role in this workspace (viewer) cannot start or cancel runs');
  });

  it('applies roles to MCP tools too', async () => {
    await signInAs('member', { [WS]: 'runner' });
    const create = await (await callMcp('qualyx.create_qa_flow', { brief: 'Check login at https://a.example' })).json();
    expect(create.error?.code).toBe(-32003);
    const list = await (await callMcp('qualyx.list_recent_runs', {})).json();
    expect(list.error).toBeUndefined();
  });
});
