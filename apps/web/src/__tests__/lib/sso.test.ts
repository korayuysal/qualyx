import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { schema } from '@qualyx/core';
import { WS, addWorkspace, freshDatabase, request, state } from '../helpers';

vi.mock('@/lib/db', async () => (await import('../helpers')).dbModule);
vi.mock('@/lib/auth', async () => (await import('../helpers')).authModule);

const { passwordLoginEnabled, resolveSsoUser, ssoConfig, userForIdentity } = await import('@/lib/sso');
const { authorizeCredentials } = await import('@/lib/credentials');
const register = await import('@/app/api/auth/register/route');

const BASE_ENV = { OIDC_ISSUER: 'http://127.0.0.1:3199', OIDC_CLIENT_ID: 'qualyx', OIDC_CLIENT_SECRET: 'secret' };
const config = (env: Record<string, string> = {}) => ssoConfig({ ...BASE_ENV, ...env })!;

async function addUser(email: string, passwordHash: string | null = 'x') {
  const [u] = await state.db.insert(schema.users).values({ email, name: 'Existing', passwordHash }).returning();
  return u;
}

async function identities() {
  return state.db.select().from(schema.userIdentities);
}

async function audit(action: string) {
  return state.db.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, action));
}

describe('ssoConfig', () => {
  it('is off until issuer, client id and secret are all set', () => {
    expect(ssoConfig({})).toBeNull();
    expect(ssoConfig({ ...BASE_ENV, OIDC_CLIENT_SECRET: ' ' })).toBeNull();
    expect(config()).toMatchObject({ displayName: 'SSO', allowedDomains: [], trustEmail: false, defaultWorkspace: null, defaultRole: 'viewer' });
  });

  it('reads domains, the default workspace and role, and never makes new users admin', () => {
    expect(config({ OIDC_ALLOWED_DOMAINS: ' Example.com, @corp.example ,', OIDC_DISPLAY_NAME: 'Okta', OIDC_TRUST_EMAIL: 'true' })).toMatchObject({
      allowedDomains: ['example.com', 'corp.example'],
      displayName: 'Okta',
      trustEmail: true,
    });
    expect(config({ OIDC_DEFAULT_WORKSPACE: 'default', OIDC_DEFAULT_ROLE: 'Runner' })).toMatchObject({ defaultWorkspace: 'default', defaultRole: 'runner' });
    expect(config({ OIDC_DEFAULT_ROLE: 'admin' }).defaultRole).toBe('viewer');
    expect(config({ OIDC_DEFAULT_ROLE: 'owner' }).defaultRole).toBe('viewer');
  });

  it('turns password sign-in off only when asked', () => {
    expect(passwordLoginEnabled({})).toBe(true);
    expect(passwordLoginEnabled({ QUALYX_PASSWORD_LOGIN: 'on' })).toBe(true);
    expect(passwordLoginEnabled({ QUALYX_PASSWORD_LOGIN: ' OFF ' })).toBe(false);
  });
});

describe('resolveSsoUser', () => {
  beforeEach(async () => {
    await freshDatabase();
  });

  it('signs up a new user without a password or workspace, and knows them next time', async () => {
    const first = await resolveSsoUser({ subject: 'sub-1', email: 'new@example.com', name: 'New Person' }, config(), { ip: '203.0.113.5' });
    expect(first).toMatchObject({ ok: true, outcome: 'created' });
    const userId = (first as { userId: string }).userId;
    const [user] = await state.db.select().from(schema.users).where(eq(schema.users.id, userId));
    expect(user).toMatchObject({ email: 'new@example.com', name: 'New Person', passwordHash: null, role: 'member' });
    expect(await state.db.select().from(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, userId))).toEqual([]);
    expect(await audit('user.register')).toEqual([
      expect.objectContaining({ workspaceId: null, actorUserId: userId, ip: '203.0.113.5', metadata: { email: 'new@example.com', method: 'sso' } }),
    ]);

    const again = await resolveSsoUser({ subject: 'sub-1', email: 'renamed@example.com' }, config());
    expect(again).toEqual({ ok: true, userId, outcome: 'returning' });
    expect(await state.db.select().from(schema.users)).toHaveLength(1);
    expect((await identities())[0]).toMatchObject({ provider: 'oidc', subject: 'sub-1', userId, email: 'renamed@example.com' });
    expect((await audit('user.login')).map((e) => e.metadata)).toEqual([{ method: 'sso', outcome: 'created' }, { method: 'sso' }]);
    expect(await userForIdentity('sub-1')).toMatchObject({ id: userId, email: 'new@example.com' });
    expect(await userForIdentity('sub-2')).toBeNull();
  });

  it('names a user without a name after their email', async () => {
    const res = await resolveSsoUser({ subject: 's', email: 'jo.doe@example.com' }, config());
    const [user] = await state.db.select().from(schema.users).where(eq(schema.users.id, (res as { userId: string }).userId));
    expect(user.name).toBe('jo.doe');
  });

  it('links an existing account only when the provider confirms the email', async () => {
    const existing = await addUser('ana@example.com');

    const unverified = await resolveSsoUser({ subject: 'sub-a', email: 'ana@example.com', emailVerified: false }, config());
    expect(unverified).toEqual({ ok: false, reason: 'email_not_verified' });
    expect(await identities()).toEqual([]);
    expect(await audit('user.login_failed')).toEqual([
      expect.objectContaining({ actorUserId: null, targetId: existing.id, metadata: { method: 'sso', reason: 'email_not_verified', email: 'ana@example.com' } }),
    ]);

    const verified = await resolveSsoUser({ subject: 'sub-a', email: 'ANA@example.com', emailVerified: 'true' }, config());
    expect(verified).toEqual({ ok: true, userId: existing.id, outcome: 'linked' });
    expect(await audit('user.sso_linked')).toHaveLength(1);
    expect(await state.db.select().from(schema.users)).toHaveLength(1);
  });

  it('trusts emails from providers that do not say, when told to', async () => {
    const existing = await addUser('ana@example.com');
    expect(await resolveSsoUser({ subject: 'sub-a', email: 'ana@example.com' }, config({ OIDC_TRUST_EMAIL: 'true' }))).toEqual({
      ok: true,
      userId: existing.id,
      outcome: 'linked',
    });
  });

  it('refuses when two accounts differ only in case, unless the email matches one exactly', async () => {
    await addUser('Ana@example.com');
    const lower = await addUser('ana@example.com');
    expect(await resolveSsoUser({ subject: 's1', email: 'ANA@example.com', emailVerified: true }, config())).toEqual({
      ok: false,
      reason: 'ambiguous_email',
    });
    expect(await resolveSsoUser({ subject: 's1', email: 'ana@example.com', emailVerified: true }, config())).toMatchObject({
      ok: true,
      userId: lower.id,
    });
  });

  it('refuses emails outside the allowed domains, and sign-ins without an email', async () => {
    const cfg = config({ OIDC_ALLOWED_DOMAINS: 'example.com' });
    expect(await resolveSsoUser({ subject: 's1', email: 'eve@evil.example' }, cfg)).toEqual({ ok: false, reason: 'domain_not_allowed' });
    expect(await resolveSsoUser({ subject: 's1', email: 'eve@sub.example.com' }, cfg)).toEqual({ ok: false, reason: 'domain_not_allowed' });
    expect(await resolveSsoUser({ subject: 's1', email: null }, cfg)).toEqual({ ok: false, reason: 'no_email' });
    expect(await state.db.select().from(schema.users)).toEqual([]);
    expect(await resolveSsoUser({ subject: 's1', email: 'ok@EXAMPLE.com' }, cfg)).toMatchObject({ ok: true, outcome: 'created' });

    // A linked user whose domain is no longer allowed is refused too.
    expect(await resolveSsoUser({ subject: 's1', email: 'ok@EXAMPLE.com' }, config({ OIDC_ALLOWED_DOMAINS: 'corp.example' }))).toEqual({
      ok: false,
      reason: 'domain_not_allowed',
    });
  });

  it('puts new users into the default workspace with the default role', async () => {
    const other = await addWorkspace('QA EU');
    const res = await resolveSsoUser({ subject: 's1', email: 'a@example.com' }, config({ OIDC_DEFAULT_WORKSPACE: 'qa-eu', OIDC_DEFAULT_ROLE: 'runner' }));
    const userId = (res as { userId: string }).userId;
    const members = await state.db.select().from(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, userId));
    expect(members).toEqual([expect.objectContaining({ workspaceId: other.id, role: 'runner' })]);
    expect((await audit('user.register'))[0]).toMatchObject({ workspaceId: other.id, metadata: { role: 'runner' } });

    // By id as well; an unknown workspace leaves the user without one rather than failing the sign-in.
    const byId = await resolveSsoUser({ subject: 's2', email: 'b@example.com' }, config({ OIDC_DEFAULT_WORKSPACE: WS }));
    const [m] = await state.db
      .select()
      .from(schema.workspaceMembers)
      .where(and(eq(schema.workspaceMembers.userId, (byId as { userId: string }).userId), eq(schema.workspaceMembers.workspaceId, WS)));
    expect(m.role).toBe('viewer');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await resolveSsoUser({ subject: 's3', email: 'c@example.com' }, config({ OIDC_DEFAULT_WORKSPACE: 'gone' }))).toMatchObject({ ok: true });
    vi.restoreAllMocks();
  });
});

describe('password sign-in with SSO', () => {
  beforeEach(async () => {
    await freshDatabase();
  });
  afterEach(() => {
    delete process.env.QUALYX_PASSWORD_LOGIN;
  });

  it('never lets an SSO-only user in with a password', async () => {
    await addUser('sso@example.com', null);
    expect(await authorizeCredentials({ email: 'sso@example.com', password: '' }, request('/x'))).toBeNull();
    expect(await authorizeCredentials({ email: 'sso@example.com', password: 'anything' }, request('/x'))).toBeNull();
  });

  it('refuses password sign-ups when sign-in is SSO only', async () => {
    process.env.QUALYX_PASSWORD_LOGIN = 'off';
    await state.db.insert(schema.inviteCodes).values({ code: 'WELCOME', workspaceId: WS });
    const res = await register.POST(request('/x', { body: { email: 'a@example.com', name: 'A', password: 'correct horse battery', inviteCode: 'WELCOME' } }));
    expect(res.status).toBe(403);
    expect(await state.db.select().from(schema.users)).toEqual([]);
  });
});
