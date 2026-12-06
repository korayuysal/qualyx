import crypto from 'node:crypto';
import { and, desc, eq, gt, isNull, isNotNull, lte, or, sql } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import * as schema from './db/schema.js';
import { users, passwordResetTokens, integrations } from './db/schema.js';
import { decryptSecret } from './crypto.js';
import { createEmailSender, type EmailTransportConfig } from './integrations/email-transport.js';
import { DEFAULT_WORKSPACE_ID } from './workspaces.js';
import { recordAudit, setAuditActor } from './audit.js';

export const RESET_TOKEN_TTL_MS = 30 * 60 * 1000;
export const RESET_RATE_WINDOW_MS = 15 * 60 * 1000;
export const RESET_MAX_REQUESTS_PER_WINDOW = 3;
export const PASSWORD_MIN_LENGTH = 8;
// bcrypt ignores everything past 72 bytes.
export const PASSWORD_MAX_BYTES = 72;

/** Any Drizzle Postgres database with the Qualyx schema (node-postgres in the app, PGlite in tests). */
export type QualyxPgDatabase = PgDatabase<PgQueryResultHKT, typeof schema>;

export interface NewResetToken {
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  /** Tokens created after this count toward the limit. */
  windowStart: Date;
  maxPerWindow: number;
}

export interface PasswordResetStore {
  /** Case-insensitive; an exact match wins if two accounts differ only by case. */
  findUserIdByEmail(email: string): Promise<string | null>;
  /** Inserts the token unless the user already has maxPerWindow tokens in the window; atomic per user. */
  createTokenIfAllowed(token: NewResetToken, now: Date): Promise<boolean>;
  deleteToken(tokenHash: string): Promise<void>;
  isTokenUsable(tokenHash: string, now: Date): Promise<boolean>;
  /**
   * Marks the token used, sets the new password and password_changed_at, and voids the user's other links,
   * atomically. Returns false if the token is unknown, used or expired.
   */
  consumeTokenAndSetPassword(tokenHash: string, passwordHash: string, now: Date): Promise<boolean>;
}

export interface ResetMail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export type SendMail = (mail: ResetMail) => Promise<void>;

export interface PasswordResetDeps {
  store: PasswordResetStore;
  /** Resolves the mail sender for account emails, or null when none is configured. */
  loadSendMail: () => Promise<SendMail | null>;
  hashPassword: (password: string) => Promise<string>;
  appUrl: string;
  now?: () => Date;
}

export type ResetPasswordResult =
  | { ok: true }
  | { ok: false; error: 'invalid_token' | 'invalid_password'; message: string };

export function hashResetToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function generateResetToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/** Returns an error message, or null when the password is acceptable. */
export function validateNewPassword(password: unknown): string | null {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
    return `Password must be at least ${PASSWORD_MIN_LENGTH} characters`;
  }
  if (Buffer.byteLength(password, 'utf8') > PASSWORD_MAX_BYTES) {
    return `Password must be at most ${PASSWORD_MAX_BYTES} bytes`;
  }
  return null;
}

export function buildResetMail(to: string, resetUrl: string): ResetMail {
  const ttlMinutes = Math.round(RESET_TOKEN_TTL_MS / 60000);
  return {
    to,
    subject: 'Reset your Qualyx password',
    text:
      `Someone asked to reset the password for this Qualyx account.\n\n` +
      `Open this link to choose a new password (valid for ${ttlMinutes} minutes):\n${resetUrl}\n\n` +
      `If you did not ask for this, ignore this email.`,
    html:
      `<p>Someone asked to reset the password for this Qualyx account.</p>` +
      `<p><a href="${resetUrl}">Choose a new password</a> (valid for ${ttlMinutes} minutes).</p>` +
      `<p>If you did not ask for this, ignore this email.</p>`,
  };
}

/**
 * Emails a reset link when the address belongs to a user. Says nothing about whether it does,
 * so callers must answer every request the same way.
 */
export async function requestPasswordReset(email: unknown, deps: PasswordResetDeps): Promise<void> {
  if (typeof email !== 'string' || !email.trim()) return;
  const sendMail = await deps.loadSendMail();
  if (!sendMail) {
    console.warn('[qualyx:password-reset] No enabled Email integration; no reset email sent.');
    return;
  }
  if (!deps.appUrl) {
    console.warn('[qualyx:password-reset] APP_URL is not set; no reset email sent.');
    return;
  }

  const now = (deps.now ?? (() => new Date()))();
  const userId = await deps.store.findUserIdByEmail(email.trim());
  if (!userId) return;

  const token = generateResetToken();
  const tokenHash = hashResetToken(token);
  const created = await deps.store.createTokenIfAllowed({
    userId,
    tokenHash,
    expiresAt: new Date(now.getTime() + RESET_TOKEN_TTL_MS),
    windowStart: new Date(now.getTime() - RESET_RATE_WINDOW_MS),
    maxPerWindow: RESET_MAX_REQUESTS_PER_WINDOW,
  }, now);
  if (!created) return;

  const resetUrl = `${deps.appUrl.replace(/\/$/, '')}/reset-password?token=${encodeURIComponent(token)}`;
  try {
    await sendMail(buildResetMail(email.trim(), resetUrl));
  } catch (err) {
    // An undelivered link must not use up one of the user's requests.
    await deps.store.deleteToken(tokenHash);
    throw err;
  }
}

export async function resetPassword(
  token: unknown,
  newPassword: unknown,
  deps: Pick<PasswordResetDeps, 'store' | 'hashPassword' | 'now'>,
): Promise<ResetPasswordResult> {
  const invalidToken: ResetPasswordResult = {
    ok: false,
    error: 'invalid_token',
    message: 'This reset link is invalid or has expired',
  };
  if (typeof token !== 'string' || !token) return invalidToken;

  const passwordError = validateNewPassword(newPassword);
  if (passwordError) return { ok: false, error: 'invalid_password', message: passwordError };

  const now = (deps.now ?? (() => new Date()))();
  const tokenHash = hashResetToken(token);
  // Checked before the deliberately slow bcrypt hash, so bogus tokens cost almost nothing.
  if (!(await deps.store.isTokenUsable(tokenHash, now))) return invalidToken;

  const passwordHash = await deps.hashPassword(newPassword as string);
  const consumed = await deps.store.consumeTokenAndSetPassword(tokenHash, passwordHash, now);
  return consumed ? { ok: true } : invalidToken;
}

/** `ip` is the client of this request, for the audit log. */
export function createPasswordResetStore(db: QualyxPgDatabase, audit: { ip?: string | null } = {}): PasswordResetStore {
  return {
    async findUserIdByEmail(email) {
      // Users without a password sign in through SSO; a reset link must not give them a way around it.
      const rows = await db
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(and(sql`lower(${users.email}) = lower(${email})`, isNotNull(users.passwordHash)));
      return (rows.find((r) => r.email === email) ?? rows[0])?.id ?? null;
    },

    async createTokenIfAllowed({ userId, tokenHash, expiresAt, windowStart, maxPerWindow }, now) {
      return db.transaction(async (tx) => {
        // Locking the user row serialises concurrent requests for the same account.
        await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update');

        await tx.delete(passwordResetTokens).where(and(
          eq(passwordResetTokens.userId, userId),
          lte(passwordResetTokens.createdAt, windowStart),
          or(isNotNull(passwordResetTokens.usedAt), lte(passwordResetTokens.expiresAt, now)),
        ));

        const [row] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(passwordResetTokens)
          .where(and(eq(passwordResetTokens.userId, userId), gt(passwordResetTokens.createdAt, windowStart)));
        if ((row?.count ?? 0) >= maxPerWindow) return false;

        await tx.insert(passwordResetTokens).values({ userId, tokenHash, expiresAt, createdAt: now });
        await recordAudit(tx, { type: 'system', ip: audit.ip }, {
          workspaceId: null,
          action: 'user.password_reset_requested',
          targetType: 'user',
          targetId: userId,
        });
        return true;
      });
    },

    async deleteToken(tokenHash) {
      await db.delete(passwordResetTokens).where(eq(passwordResetTokens.tokenHash, tokenHash));
    },

    async isTokenUsable(tokenHash, now) {
      const [row] = await db
        .select({ id: passwordResetTokens.id })
        .from(passwordResetTokens)
        .where(and(
          eq(passwordResetTokens.tokenHash, tokenHash),
          isNull(passwordResetTokens.usedAt),
          gt(passwordResetTokens.expiresAt, now),
        ))
        .limit(1);
      return Boolean(row);
    },

    async consumeTokenAndSetPassword(tokenHash, passwordHash, now) {
      return db.transaction(async (tx) => {
        // The conditional update makes the token single-use even under concurrent requests.
        const [token] = await tx
          .update(passwordResetTokens)
          .set({ usedAt: now })
          .where(and(
            eq(passwordResetTokens.tokenHash, tokenHash),
            isNull(passwordResetTokens.usedAt),
            gt(passwordResetTokens.expiresAt, now),
          ))
          .returning({ userId: passwordResetTokens.userId });
        if (!token) return false;

        // The password trigger logs the change; this gives it the client's address.
        await setAuditActor(tx, { type: 'user', userId: token.userId, ip: audit.ip });
        await tx
          .update(users)
          .set({ passwordHash, passwordChangedAt: now, updatedAt: now })
          .where(eq(users.id, token.userId));
        // Any other outstanding links for this user stop working.
        await tx
          .update(passwordResetTokens)
          .set({ usedAt: now })
          .where(and(eq(passwordResetTokens.userId, token.userId), isNull(passwordResetTokens.usedAt)));
        return true;
      });
    },
  };
}

export interface AccountEmailIntegration {
  id: string;
  type: string;
  enabled: boolean;
  isDefault: boolean;
  updatedAt: Date;
  configEncrypted: string;
}

/** Enabled Email integrations in the order account emails try them: default first, then most recently updated. */
export function orderAccountEmailIntegrations<T extends AccountEmailIntegration>(rows: T[]): T[] {
  return rows
    .filter((r) => r.type === 'email' && r.enabled)
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || b.updatedAt.getTime() - a.updatedAt.getTime());
}

/** The first enabled Email integration whose settings are usable. */
export function accountSendMailFromIntegrations(rows: AccountEmailIntegration[]): SendMail | null {
  for (const row of orderAccountEmailIntegrations(rows)) {
    const send = sendMailFromIntegration(row);
    if (send) return send;
  }
  return null;
}

/** Builds a sender from an Email integration's stored settings (SMTP or Cloudflare), or null when they are unusable. */
export function sendMailFromIntegration(row: AccountEmailIntegration): SendMail | null {
  let config: Record<string, unknown>;
  try {
    let plaintext: string;
    try {
      plaintext = decryptSecret(row.configEncrypted, undefined, `${row.id}:${row.type}`);
    } catch {
      // Rows saved before AAD binding was added.
      plaintext = decryptSecret(row.configEncrypted);
    }
    config = JSON.parse(plaintext) as Record<string, unknown>;
  } catch {
    console.warn(`[qualyx:password-reset] Could not read Email integration ${row.id}.`);
    return null;
  }

  const from = typeof config.from === 'string' ? config.from : '';
  if (!from) return null;
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const port = Number(config.smtp_port) || 587;
  const transport: EmailTransportConfig = config.provider === 'cloudflare'
    ? { provider: 'cloudflare', cf_account_id: str(config.cf_account_id), cf_api_token: str(config.cf_api_token) }
    : {
      provider: 'smtp',
      smtp_host: str(config.smtp_host),
      smtp_port: port,
      smtp_secure: typeof config.smtp_secure === 'boolean' ? config.smtp_secure : port === 465,
      smtp_user: str(config.smtp_user),
      smtp_pass: str(config.smtp_pass),
    };
  if (transport.provider === 'cloudflare' ? !transport.cf_account_id || !transport.cf_api_token : !transport.smtp_host) {
    return null;
  }

  const send = createEmailSender(transport);
  return (mail) => send({ from, ...mail });
}

/**
 * Account mail (password reset) only goes through the Default workspace's Email integration: an admin of
 * any other workspace could otherwise route reset links for every user through their own mail server.
 */
export async function loadAccountSendMail(db: QualyxPgDatabase): Promise<SendMail | null> {
  const rows = await db
    .select()
    .from(integrations)
    .where(
      and(
        eq(integrations.workspaceId, DEFAULT_WORKSPACE_ID),
        eq(integrations.type, 'email'),
        eq(integrations.enabled, true),
      ),
    )
    .orderBy(desc(integrations.isDefault), desc(integrations.updatedAt));
  return accountSendMailFromIntegrations(rows);
}
