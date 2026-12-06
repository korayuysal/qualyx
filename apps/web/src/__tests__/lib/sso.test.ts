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
const { jwtCallback, signInCallback } = await import('@/lib/auth-callbacks');
const forgot = await import('@/app/api/auth/forgot-password/route');
const reset = await import('@/app/api/auth/reset-password/route');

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
    expect(passwordLoginEnabled({ ...BASE_ENV, QUALYX_PASSWORD_LOGIN: ' OFF ' })).toBe(false);
    // Without working SSO the switch would lock everyone out, so it is ignored.
    expect(passwordLoginEnabled({ QUALYX_PASSWORD_LOGIN: 'off' })).toBe(true);
  });

  it('turns SSO off rather than allow every domain when the domain list is garbage', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(ssoConfig({ ...BASE_ENV, OIDC_ALLOWED_DOMAINS: ' @ , ' })).toBeNull();
    expect(ssoConfig({ ...BASE_ENV, OIDC_ISSUER: 'login.example.com' })).toBeNull();
    expect(ssoConfig({ ...BASE_ENV, OIDC_ISSUER: 'ftp://login.example.com' })).toBeNull();
    vi.restoreAllMocks();
  });
});

describe('resolveSsoUser', () => {
  beforeEach(async () => {
    await freshDatabase();
  });

  it('signs up a new user without a password or workspace, and knows them next time', async () => {
    const first = await resolveSsoUser({ subject: 'sub-1', email: 'new@example.com', name: 'New Person', emailVerified: true }, config(), { ip: '203.0.113.5' });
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
    expect((await identities())[0]).toMatchObject({ provider: BASE_ENV.OIDC_ISSUER, subject: 'sub-1', userId, email: 'renamed@example.com' });
    expect((await audit('user.login')).map((e) => e.metadata)).toEqual([{ method: 'sso', outcome: 'created' }, { method: 'sso' }]);
    expect(await userForIdentity(BASE_ENV.OIDC_ISSUER, 'sub-1')).toMatchObject({ id: userId, email: 'new@example.com' });
    expect(await userForIdentity(BASE_ENV.OIDC_ISSUER, 'sub-2')).toBeNull();
    // The same subject at another provider is someone else.
    expect(await userForIdentity('https://other.example', 'sub-1')).toBeNull();
  });

  it('names a user without a name after their email', async () => {
    const res = await resolveSsoUser({ subject: 's', email: 'jo.doe@example.com', emailVerified: true }, config());
    const [user] = await state.db.select().from(schema.users).where(eq(schema.users.id, (res as { userId: string }).userId));
    expect(user.name).toBe('jo.doe');
  });

  it('never creates an account for an email the provider did not confirm', async () => {
    expect(await resolveSsoUser({ subject: 's1', email: 'ceo@example.com', emailVerified: false }, config())).toEqual({
      ok: false,
      reason: 'email_not_verified',
    });
    expect(await resolveSsoUser({ subject: 's1', email: 'ceo@example.com' }, config())).toMatchObject({ ok: false });
    expect(await state.db.select().from(schema.users)).toEqual([]);
  });

  it('linking removes the old password and ends its sessions', async () => {
    const existing = await addUser('ana@example.com', 'hash-set-by-whoever-registered');
    await resolveSsoUser({ subject: 'sub-a', email: 'ana@example.com', emailVerified: true }, config());
    const [user] = await state.db.select().from(schema.users).where(eq(schema.users.id, existing.id));
    expect(user.passwordHash).toBeNull();
    expect(user.passwordChangedAt).not.toBeNull();
    expect((await audit('user.sso_linked'))[0].metadata).toEqual({ email: 'ana@example.com', passwordRemoved: true });
  });

  it('a new issuer with the same subjects does not reach old accounts', async () => {
    const first = await resolveSsoUser({ subject: '1001', email: 'a@example.com', emailVerified: true }, config());
    const other = await resolveSsoUser(
      { subject: '1001', email: 'b@example.com', emailVerified: true },
      config({ OIDC_ISSUER: 'https://other.example' }),
    );
    expect(other).toMatchObject({ ok: true, outcome: 'created' });
    expect((other as { userId: string }).userId).not.toBe((first as { userId: string }).userId);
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

  it('trusts emails from providers that do not say, when told to, but never an explicit false', async () => {
    const existing = await addUser('ana@example.com');
    for (const claim of [false, 'false']) {
      expect(await resolveSsoUser({ subject: 'sub-a', email: 'ana@example.com', emailVerified: claim }, config({ OIDC_TRUST_EMAIL: 'true' }))).toEqual({
        ok: false,
        reason: 'email_not_verified',
      });
    }
    expect(await resolveSsoUser({ subject: 'sub-a', email: 'ana@example.com' }, config({ OIDC_TRUST_EMAIL: 'true' }))).toEqual({
      ok: true,
      userId: existing.id,
      outcome: 'linked',
    });
  });

  it('refuses when two accounts differ only in case, even if one matches exactly', async () => {
    await addUser('Ana@example.com');
    await addUser('ana@example.com');
    for (const email of ['ANA@example.com', 'ana@example.com']) {
      expect(await resolveSsoUser({ subject: 's1', email, emailVerified: true }, config())).toEqual({ ok: false, reason: 'ambiguous_email' });
    }
  });

  it('stores new SSO users with a lower-case email', async () => {
    const res = await resolveSsoUser({ subject: 's1', email: 'Mixed@Example.com', emailVerified: true }, config());
    const [user] = await state.db.select().from(schema.users).where(eq(schema.users.id, (res as { userId: string }).userId));
    expect(user.email).toBe('mixed@example.com');
  });

  it('does not attach a second subject to a user already linked at this provider', async () => {
    const first = await resolveSsoUser({ subject: 'sub-a', email: 'a@example.com', emailVerified: true }, config());
    // The provider gave the address to someone else.
    expect(await resolveSsoUser({ subject: 'sub-b', email: 'a@example.com', emailVerified: true }, config())).toEqual({
      ok: false,
      reason: 'already_linked',
    });
    expect(await resolveSsoUser({ subject: 'sub-a', email: 'new-a@example.com', emailVerified: true }, config())).toMatchObject({
      ok: true,
      userId: (first as { userId: string }).userId,
    });
  });

  it('refuses emails outside the allowed domains, and sign-ins without an email', async () => {
    const cfg = config({ OIDC_ALLOWED_DOMAINS: 'example.com' });
    expect(await resolveSsoUser({ subject: 's1', email: 'eve@evil.example' }, cfg)).toEqual({ ok: false, reason: 'domain_not_allowed' });
    expect(await resolveSsoUser({ subject: 's1', email: 'eve@sub.example.com' }, cfg)).toEqual({ ok: false, reason: 'domain_not_allowed' });
    expect(await resolveSsoUser({ subject: 's1', email: null }, cfg)).toEqual({ ok: false, reason: 'no_email' });
    expect(await state.db.select().from(schema.users)).toEqual([]);
    expect(await resolveSsoUser({ subject: 's1', email: 'ok@EXAMPLE.com', emailVerified: true }, cfg)).toMatchObject({ ok: true, outcome: 'created' });

    // A linked user whose domain is no longer allowed is refused too.
    expect(await resolveSsoUser({ subject: 's1', email: 'ok@EXAMPLE.com', emailVerified: true }, config({ OIDC_ALLOWED_DOMAINS: 'corp.example' }))).toEqual({
      ok: false,
      reason: 'domain_not_allowed',
    });
  });

  it('puts new users into the default workspace with the default role', async () => {
    const other = await addWorkspace('QA EU');
    const res = await resolveSsoUser({ subject: 's1', email: 'a@example.com', emailVerified: true }, config({ OIDC_DEFAULT_WORKSPACE: 'qa-eu', OIDC_DEFAULT_ROLE: 'runner' }));
    const userId = (res as { userId: string }).userId;
    const members = await state.db.select().from(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, userId));
    expect(members).toEqual([expect.objectContaining({ workspaceId: other.id, role: 'runner' })]);
    expect((await audit('user.register'))[0]).toMatchObject({ workspaceId: other.id, metadata: { role: 'runner' } });

    // By id as well; an unknown workspace leaves the user without one rather than failing the sign-in.
    const byId = await resolveSsoUser({ subject: 's2', email: 'b@example.com', emailVerified: true }, config({ OIDC_DEFAULT_WORKSPACE: WS }));
    const [m] = await state.db
      .select()
      .from(schema.workspaceMembers)
      .where(and(eq(schema.workspaceMembers.userId, (byId as { userId: string }).userId), eq(schema.workspaceMembers.workspaceId, WS)));
    expect(m.role).toBe('viewer');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await resolveSsoUser({ subject: 's3', email: 'c@example.com', emailVerified: true }, config({ OIDC_DEFAULT_WORKSPACE: 'gone' }))).toMatchObject({ ok: true });
    vi.restoreAllMocks();
  });
});

describe('password sign-in with SSO', () => {
  beforeEach(async () => {
    await freshDatabase();
  });
  afterEach(() => {
    for (const k of ['QUALYX_PASSWORD_LOGIN', ...Object.keys(BASE_ENV)]) delete process.env[k];
  });

  it('never lets an SSO-only user in with a password', async () => {
    await addUser('sso@example.com', null);
    expect(await authorizeCredentials({ email: 'sso@example.com', password: '' }, request('/x'))).toBeNull();
    expect(await authorizeCredentials({ email: 'sso@example.com', password: 'anything' }, request('/x'))).toBeNull();
  });

  it('refuses password sign-ups when sign-in is SSO only', async () => {
    Object.assign(process.env, BASE_ENV, { QUALYX_PASSWORD_LOGIN: 'off' });
    await state.db.insert(schema.inviteCodes).values({ code: 'WELCOME', workspaceId: WS });
    const res = await register.POST(request('/x', { body: { email: 'a@example.com', name: 'A', password: 'correct horse battery', inviteCode: 'WELCOME' } }));
    expect(res.status).toBe(403);
    expect(await state.db.select().from(schema.users)).toEqual([]);
  });
});

describe('auth callbacks', () => {
  beforeEach(async () => {
    await freshDatabase();
  });

  it('signIn passes other providers through and sends refusals back to the login page', async () => {
    expect(await signInCallback(config(), { account: { provider: 'credentials' } }, null)).toBe(true);
    expect(await signInCallback(null, { account: { provider: 'oidc' }, profile: { sub: 'x' } }, null)).toBe('/login?error=sso_failed');
    expect(await signInCallback(config(), { account: { provider: 'oidc' }, profile: {} }, null)).toBe('/login?error=sso_failed');
    expect(
      await signInCallback(config({ OIDC_ALLOWED_DOMAINS: 'corp.example' }), { account: { provider: 'oidc' }, profile: { sub: 'x', email: 'a@b.example', email_verified: true } }, '203.0.113.1'),
    ).toBe('/login?error=sso_domain_not_allowed');
    expect(await signInCallback(config(), { account: { provider: 'oidc' }, profile: { sub: 'x', email: 'a@example.com', email_verified: true } }, null)).toBe(true);
  });

  it('signIn gets the email from userinfo when the ID token has none, only for the same subject', async () => {
    const calls: string[] = [];
    const fake = (userinfo: Record<string, unknown>) => async (url: string) => {
      calls.push(url);
      const body = url.endsWith('/.well-known/openid-configuration') ? { userinfo_endpoint: 'http://idp.test/userinfo' } : userinfo;
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const cfg = config({ OIDC_ISSUER: 'http://idp.test' });
    const account = { provider: 'oidc', access_token: 'at' };
    expect(
      await signInCallback(cfg, { account, profile: { sub: 'u1' } }, null, fake({ sub: 'u1', email: 'u1@example.com', email_verified: true })),
    ).toBe(true);
    expect(calls).toEqual(['http://idp.test/.well-known/openid-configuration', 'http://idp.test/userinfo']);
    // Claims about someone else are ignored.
    expect(
      await signInCallback(cfg, { account, profile: { sub: 'u2' } }, null, fake({ sub: 'u1', email: 'u2@example.com', email_verified: true })),
    ).toBe('/login?error=sso_no_email');
    // The ID token's email wins; userinfo is not asked.
    calls.length = 0;
    await signInCallback(cfg, { account, profile: { sub: 'u3', email: 'u3@example.com', email_verified: true } }, null, fake({}));
    expect(calls).toEqual([]);
    // A provider that fails is a refusal, not a crash.
    const failing = async () => new Response('no', { status: 500 });
    expect(
      await signInCallback(config({ OIDC_ISSUER: 'http://down.test' }), { account, profile: { sub: 'u4' } }, null, failing),
    ).toBe('/login?error=sso_no_email');
  });

  it('jwt puts our user id in the token, not the provider id, and ends SSO sessions on time', async () => {
    const cfg = config({ OIDC_SESSION_HOURS: '2' });
    const res = await resolveSsoUser({ subject: 'sub-1', email: 'a@example.com', emailVerified: true }, cfg);
    const userId = (res as { userId: string }).userId;
    const t0 = Date.parse('2026-12-06T10:00:00Z');

    const token = await jwtCallback(cfg, { token: { sub: 'sub-1' }, account: { provider: 'oidc', providerAccountId: 'sub-1' } }, t0);
    expect(token).toMatchObject({ id: userId, sub: userId, role: 'member', email: 'a@example.com', ssoExpiresAt: t0 + 2 * 3_600_000 });
    expect(await jwtCallback(cfg, { token: token! }, t0 + 3_600_000)).toEqual(token);
    expect(await jwtCallback(cfg, { token: token! }, t0 + 2 * 3_600_000 + 1)).toBeNull();
    // An identity signIn did not create gets no session.
    expect(await jwtCallback(cfg, { token: {}, account: { provider: 'oidc', providerAccountId: 'unknown' } }, t0)).toBeNull();
  });

  it('jwt ends a session once linking removed the password it was made with', async () => {
    const user = await addUser('ana@example.com');
    const token = await jwtCallback(config(), { token: {}, user: { id: user.id, role: 'member', passwordChangedAt: 0 } });
    expect(await jwtCallback(config(), { token: token! })).toEqual(token);
    await resolveSsoUser({ subject: 's', email: 'ana@example.com', emailVerified: true }, config());
    expect(await jwtCallback(config(), { token: token! })).toBeNull();
  });
});

describe('passwords and SSO-only users', () => {
  beforeEach(async () => {
    await freshDatabase();
  });
  afterEach(() => {
    for (const k of ['QUALYX_PASSWORD_LOGIN', ...Object.keys(BASE_ENV)]) delete process.env[k];
  });

  it('refuses password sign-in, reset links and resets when sign-in is SSO only', async () => {
    const bcryptjs = (await import('bcryptjs')).default;
    await addUser('a@example.com', await bcryptjs.hash('right password', 4));
    Object.assign(process.env, BASE_ENV, { QUALYX_PASSWORD_LOGIN: 'off' });
    expect(await authorizeCredentials({ email: 'a@example.com', password: 'right password' }, request('/x'))).toBeNull();
    expect((await forgot.POST(request('/x', { body: { email: 'a@example.com' } }))).status).toBe(403);
    expect((await reset.POST(request('/x', { body: { token: 't', password: 'a long new password' } }))).status).toBe(403);
    delete process.env.QUALYX_PASSWORD_LOGIN;
    expect(await authorizeCredentials({ email: 'a@example.com', password: 'right password' }, request('/x'))).not.toBeNull();
  });
});
