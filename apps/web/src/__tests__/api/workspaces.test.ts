import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { schema } from '@qualyx/core';
import { WS, addWorkspace, freshDatabase, params, request, signInAs, state } from '../helpers';

vi.mock('@/lib/db', async () => (await import('../helpers')).dbModule);
vi.mock('@/lib/auth', async () => (await import('../helpers')).authModule);

const workspaces = await import('@/app/api/workspaces/route');
const switcher = await import('@/app/api/workspaces/switch/route');
const join = await import('@/app/api/workspaces/join/route');
const members = await import('@/app/api/workspaces/members/route');
const member = await import('@/app/api/workspaces/members/[userId]/route');
const invites = await import('@/app/api/workspaces/invites/route');
const invite = await import('@/app/api/workspaces/invites/[id]/route');
const register = await import('@/app/api/auth/register/route');
const scenarios = await import('@/app/api/scenarios/route');

async function membership(workspaceId: string, userId: string) {
  const [row] = await state.db
    .select()
    .from(schema.workspaceMembers)
    .where(and(eq(schema.workspaceMembers.workspaceId, workspaceId), eq(schema.workspaceMembers.userId, userId)));
  return row?.role ?? null;
}

async function addScenario(workspaceId: string, name: string) {
  await state.db.insert(schema.scenarios).values({ workspaceId, name, prompt: 'p', url: 'https://a.example' });
}

async function scenarioNames(headers?: Record<string, string>) {
  const res = await scenarios.GET(request('/api/scenarios', { headers }));
  return { status: res.status, names: res.ok ? ((await res.json()) as { name: string }[]).map((s) => s.name) : [] };
}

describe('choosing the workspace', () => {
  let other: { id: string; slug: string };

  beforeEach(async () => {
    await freshDatabase();
    other = await addWorkspace('Payments team');
    await addScenario(WS, 'default scenario');
    await addScenario(other.id, 'payments scenario');
  });

  afterEach(() => {
    delete process.env.QUALYX_API_KEY;
  });

  it('uses the first workspace the user joined when nothing is chosen', async () => {
    await signInAs('member', { [other.id]: 'viewer' });
    expect(await scenarioNames()).toEqual({ status: 200, names: ['payments scenario'] });
  });

  it('follows the switcher cookie, and ignores a cookie for a workspace the user left', async () => {
    await signInAs('member', { [WS]: 'editor', [other.id]: 'viewer' });
    const res = await switcher.POST(request('/x', { body: { workspaceId: other.id } }));
    expect(res.status).toBe(200);
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toContain(`qualyx_workspace=${other.id}`);
    expect(cookie.toLowerCase()).toContain('httponly');

    expect((await scenarioNames({ cookie: `qualyx_workspace=${other.id}` })).names).toEqual(['payments scenario']);
    const stranger = await addWorkspace('Not mine');
    expect((await scenarioNames({ cookie: `qualyx_workspace=${stranger.id}` })).names).toEqual(['default scenario']);
  });

  it('refuses to switch to a workspace the user is not in', async () => {
    await signInAs('member', { [WS]: 'editor' });
    const res = await switcher.POST(request('/x', { body: { workspaceId: other.id } }));
    expect(res.status).toBe(404);
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('takes the workspace from a header by id or slug, and refuses one the caller is not in', async () => {
    await signInAs('member', { [WS]: 'editor' });
    expect((await scenarioNames({ 'x-qualyx-workspace': 'default' })).names).toEqual(['default scenario']);
    // An explicit header never falls back to another workspace.
    expect((await scenarioNames({ 'x-qualyx-workspace': other.slug })).status).toBe(404);
    expect((await scenarioNames({ 'x-qualyx-workspace': other.id })).status).toBe(404);
    // Sent but empty (an unset CI variable) is not the same as not sent.
    expect((await scenarioNames({ 'x-qualyx-workspace': '  ' })).status).toBe(404);
  });

  it('lets the API key pick any workspace with the header', async () => {
    process.env.QUALYX_API_KEY = 'test-key-123';
    const auth = { authorization: 'Bearer test-key-123' };
    expect((await scenarioNames(auth)).names).toEqual(['default scenario']);
    expect((await scenarioNames({ ...auth, 'x-qualyx-workspace': other.slug })).names).toEqual(['payments scenario']);
  });

  it('gives platform admins every workspace, their own first', async () => {
    const admin = await signInAs('admin', { [other.id]: 'viewer' });
    const res = await workspaces.GET(request('/api/workspaces'));
    const body = await res.json();
    expect(body.isPlatformAdmin).toBe(true);
    expect(body.workspaces.map((w: { id: string }) => w.id)).toEqual([other.id, WS]);
    // A platform admin acts as admin everywhere, whatever their membership says.
    expect(body.workspaces.every((w: { role: string }) => w.role === 'admin')).toBe(true);
    expect(await membership(other.id, admin.id)).toBe('viewer');
  });

  it('refuses users who belong to no workspace', async () => {
    await signInAs('member', {});
    const res = await scenarios.GET(request('/api/scenarios'));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('You are not a member of any workspace');
  });
});

describe('creating workspaces', () => {
  beforeEach(async () => {
    await freshDatabase();
  });

  it('is for platform admins, who become the first admin', async () => {
    await signInAs('member', { [WS]: 'admin' });
    expect((await workspaces.POST(request('/x', { body: { name: 'QA' } }))).status).toBe(403);

    const admin = await signInAs('admin');
    const res = await workspaces.POST(request('/x', { body: { name: 'Checkout Team (EU)' } }));
    expect(res.status).toBe(201);
    const created = await res.json();
    expect(created.slug).toBe('checkout-team-eu');
    expect(await membership(created.id, admin.id)).toBe('admin');
  });

  it('gives each workspace its own slug and refuses empty names', async () => {
    await signInAs('admin');
    const slugs = [];
    for (let i = 0; i < 3; i++) {
      slugs.push((await (await workspaces.POST(request('/x', { body: { name: 'Mobile' } }))).json()).slug);
    }
    expect(slugs).toEqual(['mobile', 'mobile-2', 'mobile-3']);
    expect((await workspaces.POST(request('/x', { body: { name: '  !!! ' } }))).status).toBe(400);
    expect((await workspaces.POST(request('/x', { body: { name: 'x'.repeat(81) } }))).status).toBe(400);
  });
});

describe('members', () => {
  beforeEach(async () => {
    await freshDatabase();
  });

  it('changes roles and removes members of the current workspace only', async () => {
    const viewer = await signInAs('member', { [WS]: 'viewer' });
    const other = await addWorkspace();
    const outsider = await signInAs('member', { [other.id]: 'editor' });
    await signInAs('member', { [WS]: 'admin' });

    const patch = await member.PATCH(request('/x', { method: 'PATCH', body: { role: 'runner' } }), params({ userId: viewer.id }));
    expect(patch.status).toBe(200);
    expect(await membership(WS, viewer.id)).toBe('runner');

    const elsewhere = await member.PATCH(request('/x', { method: 'PATCH', body: { role: 'viewer' } }), params({ userId: outsider.id }));
    expect(elsewhere.status).toBe(404);
    expect(await membership(other.id, outsider.id)).toBe('editor');

    expect((await member.PATCH(request('/x', { method: 'PATCH', body: { role: 'owner' } }), params({ userId: viewer.id }))).status).toBe(400);

    expect((await member.DELETE(request('/x', { method: 'DELETE' }), params({ userId: viewer.id }))).status).toBe(200);
    expect(await membership(WS, viewer.id)).toBeNull();
    const list = await (await members.GET(request('/x'))).json();
    expect(list.map((m: { userId: string }) => m.userId)).not.toContain(viewer.id);
  });

  it('never leaves a workspace without an admin', async () => {
    const admin = await signInAs('member', { [WS]: 'admin' });
    const demote = await member.PATCH(request('/x', { method: 'PATCH', body: { role: 'editor' } }), params({ userId: admin.id }));
    expect(demote.status).toBe(409);
    expect((await member.DELETE(request('/x', { method: 'DELETE' }), params({ userId: admin.id }))).status).toBe(409);
    expect(await membership(WS, admin.id)).toBe('admin');

    const second = await signInAs('member', { [WS]: 'admin' });
    expect((await member.PATCH(request('/x', { method: 'PATCH', body: { role: 'viewer' } }), params({ userId: admin.id }))).status).toBe(200);
    expect(await membership(WS, admin.id)).toBe('viewer');
    expect(await membership(WS, second.id)).toBe('admin');
  });

  it('is managed by workspace admins only', async () => {
    const viewer = await signInAs('member', { [WS]: 'viewer' });
    await signInAs('member', { [WS]: 'editor' });
    expect((await member.PATCH(request('/x', { method: 'PATCH', body: { role: 'admin' } }), params({ userId: viewer.id }))).status).toBe(403);
    expect((await member.DELETE(request('/x', { method: 'DELETE' }), params({ userId: viewer.id }))).status).toBe(403);
    expect((await members.GET(request('/x'))).status).toBe(200);
  });
});

describe('invites', () => {
  const account = { name: 'Ada', email: 'ada@example.com', password: 'a long enough password' };

  beforeEach(async () => {
    await freshDatabase();
  });

  async function createInvite(role: string) {
    const res = await invites.POST(request('/x', { body: { role } }));
    expect(res.status).toBe(201);
    return res.json() as Promise<{ id: string; code: string; role: string; expiresAt: string }>;
  }

  it('signs a new user up into the inviting workspace with the invite role', async () => {
    const other = await addWorkspace();
    await signInAs('member', { [other.id]: 'admin' });
    const { code, expiresAt } = await createInvite('runner');
    expect(new Date(expiresAt).getTime() - Date.now()).toBeGreaterThan(6.9 * 24 * 60 * 60 * 1000);

    const res = await register.POST(request('/x', { body: { ...account, inviteCode: code } }));
    expect(res.status).toBe(200);
    const { userId } = await res.json();
    expect(await membership(other.id, userId)).toBe('runner');
    expect(await membership(WS, userId)).toBeNull();

    const again = await register.POST(request('/x', { body: { ...account, email: 'b@example.com', inviteCode: code } }));
    expect(again.status).toBe(400);
  });

  it('refuses a short password without using up the invite', async () => {
    await signInAs('member', { [WS]: 'admin' });
    const { code } = await createInvite('viewer');
    const res = await register.POST(request('/x', { body: { ...account, password: 'short', inviteCode: code } }));
    expect(res.status).toBe(400);
    expect((await register.POST(request('/x', { body: { ...account, inviteCode: code } }))).status).toBe(200);
  });

  it('lets a signed-in user join another workspace once', async () => {
    const other = await addWorkspace();
    await signInAs('member', { [other.id]: 'admin' });
    const { code } = await createInvite('editor');
    const second = await createInvite('viewer');

    const user = await signInAs('member', { [WS]: 'viewer' });
    const res = await join.POST(request('/x', { body: { inviteCode: code } }));
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toContain(`qualyx_workspace=${other.id}`);
    expect(await membership(other.id, user.id)).toBe('editor');

    expect((await join.POST(request('/x', { body: { inviteCode: code } }))).status).toBe(400);
    // Already a member: the second invite stays unused for someone else.
    expect((await join.POST(request('/x', { body: { inviteCode: second.code } }))).status).toBe(409);
    const [unused] = await state.db.select().from(schema.inviteCodes).where(eq(schema.inviteCodes.id, second.id));
    expect(unused.usedBy).toBeNull();
  });

  it('refuses expired codes and needs a session to join', async () => {
    await signInAs('member', { [WS]: 'admin' });
    const { id, code } = await createInvite('viewer');
    await state.db.update(schema.inviteCodes).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.inviteCodes.id, id));
    await signInAs('member', {});
    expect((await join.POST(request('/x', { body: { inviteCode: code } }))).status).toBe(400);
    state.session = null;
    expect((await join.POST(request('/x', { body: { inviteCode: code } }))).status).toBe(401);
  });

  it('lists and withdraws open invites of the current workspace only', async () => {
    const other = await addWorkspace();
    await signInAs('member', { [other.id]: 'admin' });
    const theirs = await createInvite('viewer');

    await signInAs('member', { [WS]: 'admin' });
    const mine = await createInvite('editor');
    const list = await (await invites.GET(request('/x'))).json();
    expect(list.map((i: { id: string }) => i.id)).toEqual([mine.id]);

    expect((await invite.DELETE(request('/x', { method: 'DELETE' }), params({ id: theirs.id }))).status).toBe(404);
    expect((await invite.DELETE(request('/x', { method: 'DELETE' }), params({ id: mine.id }))).status).toBe(200);
    expect(await (await invites.GET(request('/x'))).json()).toEqual([]);

    const expired = await createInvite('viewer');
    await state.db.update(schema.inviteCodes).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.inviteCodes.id, expired.id));
    expect(await (await invites.GET(request('/x'))).json()).toEqual([]);
  });

  it('is for workspace admins only', async () => {
    await signInAs('member', { [WS]: 'editor' });
    expect((await invites.POST(request('/x', { body: { role: 'admin' } }))).status).toBe(403);
    expect((await invites.GET(request('/x'))).status).toBe(403);
  });
});
