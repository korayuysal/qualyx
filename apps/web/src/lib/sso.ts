import { and, eq, sql } from 'drizzle-orm';
import { isWorkspaceRole, recordAudit, schema, type AuditActor, type WorkspaceRole } from '@qualyx/core';
import { db } from '@/lib/db';
// Not from ./workspace: that imports auth, which imports this module.
import { isUniqueViolation } from '@/lib/db-errors';

/** Provider id in Auth.js and in user_identities. */
export const SSO_PROVIDER = 'oidc';

export interface SsoConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Button label: "Sign in with <displayName>". */
  displayName: string;
  /** Lower-case email domains allowed to sign in through SSO; empty allows any. */
  allowedDomains: string[];
  /** Treat the provider's emails as verified (for providers that do not send email_verified, like Entra ID). */
  trustEmail: boolean;
  /** New SSO users join this workspace (id or slug) with defaultRole; without it they are asked for an invite code. */
  defaultWorkspace: string | null;
  defaultRole: WorkspaceRole;
  /** SSO sessions end after this, so someone removed at the provider loses access within hours, not weeks. */
  sessionHours: number;
}

/** SSO settings from the environment, or null when SSO is not set up. */
export function ssoConfig(env: Record<string, string | undefined> = process.env): SsoConfig | null {
  const issuer = env.OIDC_ISSUER?.trim();
  const clientId = env.OIDC_CLIENT_ID?.trim();
  const clientSecret = env.OIDC_CLIENT_SECRET?.trim();
  if (!issuer || !clientId || !clientSecret) return null;
  if (!/^https?:\/\/[^/]/i.test(issuer) || !URL.canParse(issuer)) {
    console.error('[sso] OIDC_ISSUER must be an http(s) URL; SSO is off');
    return null;
  }
  const role = env.OIDC_DEFAULT_ROLE?.trim().toLowerCase();
  const allowedDomains = (env.OIDC_ALLOWED_DOMAINS ?? '')
    .split(',')
    .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);
  if (env.OIDC_ALLOWED_DOMAINS?.trim() && allowedDomains.length === 0) {
    // A list that parses to nothing must not quietly allow every domain.
    console.error('[sso] OIDC_ALLOWED_DOMAINS has no valid domain; SSO is off');
    return null;
  }
  return {
    issuer,
    clientId,
    clientSecret,
    displayName: env.OIDC_DISPLAY_NAME?.trim() || 'SSO',
    allowedDomains,
    trustEmail: env.OIDC_TRUST_EMAIL === 'true',
    defaultWorkspace: env.OIDC_DEFAULT_WORKSPACE?.trim() || null,
    // Never admin by default: admins are made by other admins.
    defaultRole: isWorkspaceRole(role) && role !== 'admin' ? role : 'viewer',
    sessionHours: Math.min(Math.max(Number(env.OIDC_SESSION_HOURS) || 12, 1), 24 * 30),
  };
}

/**
 * Email and password sign-in, unless QUALYX_PASSWORD_LOGIN=off (SSO only). Without working SSO settings the switch
 * is ignored: turning both off would lock everyone out.
 */
export function passwordLoginEnabled(env: Record<string, string | undefined> = process.env): boolean {
  if (env.QUALYX_PASSWORD_LOGIN?.trim().toLowerCase() !== 'off') return true;
  return ssoConfig(env) === null;
}

export interface SsoProfile {
  subject: string;
  email?: string | null;
  emailVerified?: unknown;
  name?: string | null;
}

export type SsoRefusal = 'no_email' | 'domain_not_allowed' | 'email_not_verified' | 'ambiguous_email' | 'already_linked';
export type SsoResult =
  | { ok: true; userId: string; outcome: 'returning' | 'linked' | 'created' }
  | { ok: false; reason: SsoRefusal; userId?: string };

/** Shown on the login page after a refused SSO sign-in. */
export const SSO_REFUSAL_MESSAGES: Record<SsoRefusal, string> = {
  no_email: 'Your sign-in provider did not share an email address.',
  domain_not_allowed: 'Your email domain is not allowed to sign in here.',
  email_not_verified: 'Your sign-in provider did not confirm your email address. Ask an admin.',
  ambiguous_email: 'More than one account uses your email address. Ask an admin.',
  already_linked: 'The account with your email belongs to another single sign-on user. Ask an admin.',
};

function domainOf(email: string) {
  return email.slice(email.lastIndexOf('@') + 1).toLowerCase();
}

/**
 * Find or create the user for an SSO sign-in: by the linked identity (issuer + subject) first. Otherwise the
 * provider must vouch for the email, or anyone could claim an existing account or squat an address before its
 * owner arrives; then link the user with that email, or sign them up. Every outcome is audited.
 */
export async function resolveSsoUser(profile: SsoProfile, config: SsoConfig, actor: Pick<AuditActor, 'ip'> = {}): Promise<SsoResult> {
  const email = profile.email?.trim() ?? '';
  const refuse = async (reason: SsoRefusal, userId: string | null = null): Promise<SsoResult> => {
    await recordAudit(db, { type: 'user', userId: null, ip: actor.ip }, {
      workspaceId: null,
      action: 'user.login_failed',
      targetType: 'user',
      targetId: userId,
      metadata: { method: 'sso', reason, email: email.slice(0, 254) },
    });
    return { ok: false, reason };
  };

  if (!email || !email.includes('@')) return refuse('no_email');
  if (config.allowedDomains.length > 0 && !config.allowedDomains.includes(domainOf(email))) {
    return refuse('domain_not_allowed');
  }

  for (let attempt = 0; ; attempt++) {
    let result: SsoResult;
    try {
      result = await db.transaction(async (tx) => {
        const login = async (userId: string, outcome: 'returning' | 'linked' | 'created'): Promise<SsoResult> => {
          await recordAudit(tx, { type: 'user', userId, ip: actor.ip }, {
            workspaceId: null,
            action: 'user.login',
            targetType: 'user',
            targetId: userId,
            metadata: { method: 'sso', ...(outcome === 'returning' ? {} : { outcome }) },
          });
          return { ok: true, userId, outcome };
        };

        const [identity] = await tx
          .update(schema.userIdentities)
          .set({ lastLoginAt: new Date(), email })
          .where(and(eq(schema.userIdentities.provider, config.issuer), eq(schema.userIdentities.subject, profile.subject)))
          .returning({ userId: schema.userIdentities.userId });
        if (identity) return login(identity.userId, 'returning');

        // OIDC_TRUST_EMAIL covers providers that leave the claim out, never one that says false.
        const claim = profile.emailVerified;
        const verified = claim === true || claim === 'true' || (config.trustEmail && (claim === undefined || claim === null));

        const sameEmail = await tx
          .select({ id: schema.users.id, email: schema.users.email })
          .from(schema.users)
          .where(sql`lower(${schema.users.email}) = lower(${email})`);
        if (sameEmail.length > 1) return { ok: false, reason: 'ambiguous_email' };
        const existing = sameEmail[0];
        if (!verified) return { ok: false, reason: 'email_not_verified', userId: existing?.id };

        if (existing) {
          // An address that moved at the provider to someone else must not reach the account of its old owner,
          // who is already linked under their own subject.
          const [linked] = await tx
            .select({ subject: schema.userIdentities.subject })
            .from(schema.userIdentities)
            .where(and(eq(schema.userIdentities.provider, config.issuer), eq(schema.userIdentities.userId, existing.id)))
            .limit(1);
          if (linked) return { ok: false, reason: 'already_linked', userId: existing.id };
          await tx.insert(schema.userIdentities).values({ provider: config.issuer, subject: profile.subject, userId: existing.id, email });
          // The password was set by whoever registered the address, which Qualyx never verified: from now on the
          // account is the SSO user's alone. Removing it also ends every session made with it.
          const [old] = await tx
            .select({ passwordHash: schema.users.passwordHash })
            .from(schema.users)
            .where(eq(schema.users.id, existing.id))
            .for('update');
          if (old?.passwordHash) {
            await tx
              .update(schema.users)
              .set({ passwordHash: null, passwordChangedAt: new Date(), updatedAt: new Date() })
              .where(eq(schema.users.id, existing.id));
          }
          await recordAudit(tx, { type: 'user', userId: existing.id, ip: actor.ip }, {
            workspaceId: null,
            action: 'user.sso_linked',
            targetType: 'user',
            targetId: existing.id,
            metadata: { email, passwordRemoved: Boolean(old?.passwordHash) },
          });
          return login(existing.id, 'linked');
        }

        const name = profile.name?.trim() || email.slice(0, email.indexOf('@'));
        // Lower-case, so a later sign-up with another capitalisation is caught as the same address.
        const [user] = await tx
          .insert(schema.users)
          .values({ email: email.toLowerCase(), name: name.slice(0, 200), passwordHash: null })
          .returning();
        await tx.insert(schema.userIdentities).values({ provider: config.issuer, subject: profile.subject, userId: user.id, email });

        let joined: { id: string; role: WorkspaceRole } | null = null;
        if (config.defaultWorkspace) {
          const ref = config.defaultWorkspace;
          const [ws] = await tx
            .select({ id: schema.workspaces.id })
            .from(schema.workspaces)
            .where(sql`${schema.workspaces.id}::text = ${ref} or ${schema.workspaces.slug} = ${ref.toLowerCase()}`)
            .limit(1);
          if (ws) {
            await tx.insert(schema.workspaceMembers).values({ workspaceId: ws.id, userId: user.id, role: config.defaultRole });
            joined = { id: ws.id, role: config.defaultRole };
          } else {
            console.error(`[sso] OIDC_DEFAULT_WORKSPACE "${ref}" does not exist; the new user has no workspace`);
          }
        }
        await recordAudit(tx, { type: 'user', userId: user.id, ip: actor.ip }, {
          workspaceId: joined?.id ?? null,
          action: 'user.register',
          targetType: 'user',
          targetId: user.id,
          metadata: { email, method: 'sso', ...(joined ? { role: joined.role } : {}) },
        });
        return login(user.id, 'created');
      });
    } catch (err) {
      // The same person signing in twice at once: the other request created the identity first.
      if (attempt < 2 && isUniqueViolation(err)) continue;
      throw err;
    }
    // Refusals found inside the transaction are logged after it.
    return result.ok ? result : refuse(result.reason, result.userId ?? null);
  }
}

/** The user an SSO identity of this issuer belongs to, for the session token. */
export async function userForIdentity(issuer: string, subject: string) {
  const [row] = await db
    .select({
      id: schema.users.id,
      email: schema.users.email,
      name: schema.users.name,
      role: schema.users.role,
      passwordChangedAt: schema.users.passwordChangedAt,
    })
    .from(schema.userIdentities)
    .innerJoin(schema.users, eq(schema.users.id, schema.userIdentities.userId))
    .where(and(eq(schema.userIdentities.provider, issuer), eq(schema.userIdentities.subject, subject)))
    .limit(1);
  return row ?? null;
}
