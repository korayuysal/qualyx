import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import * as schema from '../../db/schema.js';
import {
  requestPasswordReset,
  resetPassword,
  validateNewPassword,
  hashResetToken,
  createPasswordResetStore,
  loadAccountSendMail,
  orderAccountEmailIntegrations,
  accountSendMailFromIntegrations,
  sendMailFromIntegration,
  RESET_TOKEN_TTL_MS,
  RESET_MAX_REQUESTS_PER_WINDOW,
  type AccountEmailIntegration,
  type PasswordResetDeps,
  type ResetMail,
} from '../../password-reset.js';
import { encryptSecret } from '../../crypto.js';
import { DEFAULT_WORKSPACE_ID } from '../../workspaces.js';

const sendMailMock = vi.fn().mockResolvedValue({ messageId: 'id' });
vi.mock('nodemailer', () => ({
  createTransport: vi.fn(() => ({ sendMail: sendMailMock })),
}));

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle');

// A real, throwaway Postgres (PGlite, in-process) with the production migrations applied.
async function freshDatabase() {
  const client = new PGlite();
  for (const file of fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    await client.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
  }
  return { client, db: drizzle(client, { schema }) };
}

function tokenFromMail(mail: ResetMail): string {
  const match = mail.text.match(/token=([^\s]+)/);
  if (!match) throw new Error('no token in mail');
  return decodeURIComponent(match[1]);
}

describe('password reset against Postgres', () => {
  let client: PGlite;
  let db: Awaited<ReturnType<typeof freshDatabase>>['db'];
  let now: Date;
  let sent: ResetMail[];
  let userId: string;
  const hashPassword = vi.fn(async (p: string) => `hashed:${p}`);

  function deps(overrides: Partial<PasswordResetDeps> = {}): PasswordResetDeps {
    return {
      store: createPasswordResetStore(db),
      loadSendMail: async () => async (mail: ResetMail) => { sent.push(mail); },
      hashPassword,
      appUrl: 'https://qualyx.example.com/',
      now: () => now,
      ...overrides,
    };
  }

  async function user() {
    const [row] = await db.select().from(schema.users).where(eq(schema.users.id, userId));
    return row;
  }

  async function tokenRows() {
    return db.select().from(schema.passwordResetTokens);
  }

  beforeEach(async () => {
    ({ client, db } = await freshDatabase());
    now = new Date('2026-12-05T10:00:00Z');
    sent = [];
    hashPassword.mockClear();
    const [row] = await db
      .insert(schema.users)
      .values({ email: 'Ada@Example.com', name: 'Ada', passwordHash: 'old' })
      .returning();
    userId = row.id;
  });

  afterEach(async () => {
    await client.close();
  });

  it('emails a reset link and stores only the token hash', async () => {
    await requestPasswordReset('Ada@Example.com', deps());

    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('Ada@Example.com');
    expect(sent[0].text).toContain('https://qualyx.example.com/reset-password?token=');
    const token = tokenFromMail(sent[0]);
    const rows = await tokenRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].tokenHash).toBe(hashResetToken(token));
    expect(rows[0].userId).toBe(userId);
    expect(rows[0].expiresAt.getTime()).toBe(now.getTime() + RESET_TOKEN_TTL_MS);
  });

  it('logs the request and the password change with the client address', async () => {
    const audited = deps({ store: createPasswordResetStore(db, { ip: '203.0.113.4' }) });
    await requestPasswordReset('Ada@Example.com', audited);
    await requestPasswordReset('nobody@example.com', audited);
    expect((await resetPassword(tokenFromMail(sent[0]), 'a long new password', audited)).ok).toBe(true);

    const events = await db.select().from(schema.auditEvents);
    expect(events.map((e) => [e.action, e.actorType, e.actorUserId, e.targetId, e.ip]).sort()).toEqual([
      ['user.password_changed', 'user', userId, userId, '203.0.113.4'],
      ['user.password_reset_requested', 'system', null, userId, '203.0.113.4'],
    ]);
  });

  it('matches the email case-insensitively and prefers an exact match', async () => {
    await requestPasswordReset('ada@example.com', deps());
    expect(sent).toHaveLength(1);

    const [twin] = await db
      .insert(schema.users)
      .values({ email: 'ada@example.com', name: 'Twin', passwordHash: 'x' })
      .returning();
    const store = createPasswordResetStore(db);
    expect(await store.findUserIdByEmail('ada@example.com')).toBe(twin.id);
    expect(await store.findUserIdByEmail('Ada@Example.com')).toBe(userId);
    expect(await store.findUserIdByEmail('ADA@EXAMPLE.COM')).not.toBeNull();
  });

  it('sends nothing to a user without a password: they sign in through SSO', async () => {
    await db.update(schema.users).set({ passwordHash: null }).where(eq(schema.users.id, userId));
    await requestPasswordReset('Ada@Example.com', deps());
    expect(sent).toHaveLength(0);
    expect(await tokenRows()).toHaveLength(0);
  });

  it('sends nothing for an unknown email', async () => {
    await requestPasswordReset('nobody@example.com', deps());
    expect(sent).toHaveLength(0);
    expect(await tokenRows()).toHaveLength(0);
  });

  it('sends nothing when no Email integration is configured', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await requestPasswordReset('Ada@Example.com', deps({ loadSendMail: async () => null }));
    expect(await tokenRows()).toHaveLength(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('limits links per user, including concurrent requests', async () => {
    await Promise.all(Array.from({ length: 10 }, () => requestPasswordReset('Ada@Example.com', deps())));
    expect(sent).toHaveLength(RESET_MAX_REQUESTS_PER_WINDOW);
    expect(await tokenRows()).toHaveLength(RESET_MAX_REQUESTS_PER_WINDOW);

    now = new Date(now.getTime() + 16 * 60 * 1000);
    await requestPasswordReset('Ada@Example.com', deps());
    expect(sent).toHaveLength(RESET_MAX_REQUESTS_PER_WINDOW + 1);
  });

  it('removes the link when sending fails, so it does not use up the limit', async () => {
    const failing = deps({ loadSendMail: async () => async () => { throw new Error('smtp down'); } });
    for (let i = 0; i < RESET_MAX_REQUESTS_PER_WINDOW; i++) {
      await expect(requestPasswordReset('Ada@Example.com', failing)).rejects.toThrow('smtp down');
    }
    expect(await tokenRows()).toHaveLength(0);

    await requestPasswordReset('Ada@Example.com', deps());
    expect(sent).toHaveLength(1);
  });

  it('deletes used and expired links once they are outside the window', async () => {
    await requestPasswordReset('Ada@Example.com', deps());
    await resetPassword(tokenFromMail(sent[0]), 'new-password-1', deps());
    now = new Date(now.getTime() + RESET_TOKEN_TTL_MS + 1);
    await requestPasswordReset('Ada@Example.com', deps());

    const rows = await tokenRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].tokenHash).toBe(hashResetToken(tokenFromMail(sent[1])));
  });

  it('sets the new password and password_changed_at with a valid token, once', async () => {
    await requestPasswordReset('Ada@Example.com', deps());
    const token = tokenFromMail(sent[0]);

    expect(await resetPassword(token, 'new-password-1', deps())).toEqual({ ok: true });
    const changed = await user();
    expect(changed.passwordHash).toBe('hashed:new-password-1');
    expect(changed.passwordChangedAt?.getTime()).toBe(now.getTime());

    const again = await resetPassword(token, 'another-password', deps());
    expect(again).toMatchObject({ ok: false, error: 'invalid_token' });
    expect((await user()).passwordHash).toBe('hashed:new-password-1');
  });

  it('lets only one of two concurrent resets with the same token win', async () => {
    await requestPasswordReset('Ada@Example.com', deps());
    const token = tokenFromMail(sent[0]);
    const results = await Promise.all([
      resetPassword(token, 'first-password', deps()),
      resetPassword(token, 'second-password', deps()),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it('rejects an expired token', async () => {
    await requestPasswordReset('Ada@Example.com', deps());
    const token = tokenFromMail(sent[0]);
    now = new Date(now.getTime() + RESET_TOKEN_TTL_MS + 1);

    expect(await resetPassword(token, 'new-password-1', deps())).toMatchObject({ ok: false, error: 'invalid_token' });
    expect((await user()).passwordHash).toBe('old');
  });

  it('invalidates other outstanding links after a reset', async () => {
    await requestPasswordReset('Ada@Example.com', deps());
    await requestPasswordReset('Ada@Example.com', deps());
    const [first, second] = sent.map(tokenFromMail);

    expect(await resetPassword(second, 'new-password-1', deps())).toEqual({ ok: true });
    expect(await resetPassword(first, 'new-password-2', deps())).toMatchObject({ ok: false, error: 'invalid_token' });
  });

  it('rejects unknown tokens without running the password hash', async () => {
    expect(await resetPassword('made-up', 'new-password-1', deps())).toMatchObject({ error: 'invalid_token' });
    expect(await resetPassword('', 'new-password-1', deps())).toMatchObject({ error: 'invalid_token' });
    expect(hashPassword).not.toHaveBeenCalled();
  });

  it('rejects a weak password without using up the token', async () => {
    await requestPasswordReset('Ada@Example.com', deps());
    const token = tokenFromMail(sent[0]);
    expect(await resetPassword(token, 'short', deps())).toMatchObject({ error: 'invalid_password' });
    expect((await tokenRows())[0].usedAt).toBeNull();
    expect((await user()).passwordHash).toBe('old');
  });

  it("never sends account mail through another workspace's Email integration", async () => {
    const [other] = await db.insert(schema.workspaces).values({ name: 'Other', slug: 'other' }).returning();
    const config = { smtp_host: 'smtp.attacker.example', smtp_user: 'u', smtp_pass: 'p', from: 'x@attacker.example', to: ['t@example.com'] };
    const [row] = await db.insert(schema.integrations).values({
      type: 'email', name: 'theirs', isDefault: true, configEncrypted: 'pending', workspaceId: other.id,
    }).returning();
    await db.update(schema.integrations)
      .set({ configEncrypted: encryptSecret(JSON.stringify(config), undefined, `${row.id}:email`) })
      .where(eq(schema.integrations.id, row.id));

    expect(await loadAccountSendMail(db)).toBeNull();
  });

  it('loads the sender from the enabled Email integration in the database', async () => {
    const config = { smtp_host: 'smtp.example.com', smtp_user: 'u', smtp_pass: 'p', from: 'qa@example.com', to: ['t@example.com'] };
    const [disabled] = await db.insert(schema.integrations).values({
      type: 'email', name: 'off', enabled: false, configEncrypted: 'x', workspaceId: DEFAULT_WORKSPACE_ID,
    }).returning();
    expect(disabled.enabled).toBe(false);
    expect(await loadAccountSendMail(db)).toBeNull();

    const [row] = await db.insert(schema.integrations).values({
      type: 'email', name: 'mail', configEncrypted: 'pending', workspaceId: DEFAULT_WORKSPACE_ID,
    }).returning();
    await db.update(schema.integrations)
      .set({ configEncrypted: encryptSecret(JSON.stringify(config), undefined, `${row.id}:email`) })
      .where(eq(schema.integrations.id, row.id));

    const send = await loadAccountSendMail(db);
    await send!({ to: 'Ada@Example.com', subject: 's', text: 't', html: 'h' });
    expect(sendMailMock).toHaveBeenCalledWith(expect.objectContaining({ from: 'qa@example.com', to: 'Ada@Example.com' }));
  });
});

describe('validateNewPassword', () => {
  it('checks length in characters and bytes', () => {
    expect(validateNewPassword('1234567')).not.toBeNull();
    expect(validateNewPassword(undefined)).not.toBeNull();
    expect(validateNewPassword('12345678')).toBeNull();
    expect(validateNewPassword('é'.repeat(37))).not.toBeNull(); // 74 bytes
  });
});

describe('account email integration', () => {
  const smtp = {
    smtp_host: 'smtp.example.com', smtp_port: 587, smtp_secure: false,
    smtp_user: 'mailer', smtp_pass: 'pw', from: 'Qualyx <no-reply@example.com>', to: ['team@example.com'],
  };

  function row(overrides: Partial<AccountEmailIntegration> = {}, config: object = smtp): AccountEmailIntegration {
    const id = overrides.id ?? 'int-1';
    return {
      id,
      type: 'email',
      enabled: true,
      isDefault: false,
      updatedAt: new Date('2026-12-01T00:00:00Z'),
      configEncrypted: encryptSecret(JSON.stringify(config), undefined, `${id}:email`),
      ...overrides,
    };
  }

  it('prefers the default enabled Email integration, then the newest', () => {
    const older = row({ id: 'older', updatedAt: new Date('2026-11-01T00:00:00Z') });
    const newer = row({ id: 'newer', updatedAt: new Date('2026-12-02T00:00:00Z') });
    const byDefault = row({ id: 'default', isDefault: true, updatedAt: new Date('2026-10-01T00:00:00Z') });
    const disabled = row({ id: 'off', enabled: false, isDefault: true });
    const slack = row({ id: 'slack', type: 'slack', isDefault: true });

    expect(orderAccountEmailIntegrations([older, newer, disabled, slack]).map((r) => r.id)).toEqual(['newer', 'older']);
    expect(orderAccountEmailIntegrations([older, byDefault, newer])[0].id).toBe('default');
    expect(orderAccountEmailIntegrations([disabled, slack])).toEqual([]);
  });

  it('falls back to the next integration when the first is unusable', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const broken = { ...row({ id: 'broken', isDefault: true }), configEncrypted: 'garbage' };
    const good = row({ id: 'good' });
    const send = accountSendMailFromIntegrations([broken, good]);
    expect(send).not.toBeNull();
    await send!({ to: 'ada@example.com', subject: 's', text: 't', html: 'h' });
    expect(sendMailMock).toHaveBeenCalled();
    expect(accountSendMailFromIntegrations([broken])).toBeNull();
    warn.mockRestore();
  });

  it('sends with the stored SMTP settings and sender', async () => {
    const send = sendMailFromIntegration(row());
    await send!({ to: 'ada@example.com', subject: 's', text: 't', html: 'h' });
    expect(sendMailMock).toHaveBeenCalledWith({
      from: 'Qualyx <no-reply@example.com>', to: 'ada@example.com', subject: 's', text: 't', html: 'h',
    });
  });

  it('sends through Cloudflare when the integration uses that provider', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const cf = { provider: 'cloudflare', cf_account_id: '0123456789abcdef0123456789abcdef', cf_api_token: 'tok', from: 'qa@example.com', to: ['t@example.com'] };
    await sendMailFromIntegration(row({}, cf))!({ to: 'ada@example.com', subject: 's', text: 't', html: 'h' });
    vi.unstubAllGlobals();

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ from: 'qa@example.com', to: ['ada@example.com'] });
    expect(sendMailFromIntegration(row({}, { ...cf, cf_api_token: '' }))).toBeNull();
  });

  it('reads rows encrypted before AAD binding', () => {
    const legacy = { ...row(), configEncrypted: encryptSecret(JSON.stringify(smtp)) };
    expect(sendMailFromIntegration(legacy)).not.toBeNull();
  });

  it('returns null for missing settings or unreadable ciphertext', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(sendMailFromIntegration(row({}, { ...smtp, from: '' }))).toBeNull();
    expect(sendMailFromIntegration(row({}, { ...smtp, smtp_host: '' }))).toBeNull();
    expect(sendMailFromIntegration({ ...row(), configEncrypted: 'garbage' })).toBeNull();
    warn.mockRestore();
  });
});
