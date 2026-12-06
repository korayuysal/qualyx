import { eq } from 'drizzle-orm';
import { schema } from '@qualyx/core';
import { db } from './db';
import { SSO_PROVIDER, resolveSsoUser, userForIdentity, type SsoConfig } from './sso';

/** Auth.js signIn callback: true to go on, or the login page with the reason SSO was refused. */
export async function signInCallback(
  sso: SsoConfig | null,
  { account, profile }: { account?: { provider?: string } | null; profile?: Record<string, unknown> | null },
  ip: string | null,
): Promise<boolean | string> {
  if (account?.provider !== SSO_PROVIDER) return true;
  if (!sso || !profile?.sub) return '/login?error=sso_failed';
  const result = await resolveSsoUser(
    {
      subject: String(profile.sub),
      email: typeof profile.email === 'string' ? profile.email : null,
      emailVerified: profile.email_verified,
      name: typeof profile.name === 'string' ? profile.name : null,
    },
    sso,
    { ip },
  );
  return result.ok ? true : `/login?error=sso_${result.reason}`;
}

type Token = Record<string, unknown>;

/**
 * Auth.js jwt callback. Returning null clears the session cookie: when the user is gone, their password changed,
 * or an SSO session has run its course.
 */
export async function jwtCallback(
  sso: SsoConfig | null,
  { token, user, account }: { token: Token; user?: unknown; account?: { provider?: string; providerAccountId?: string } | null },
  now = Date.now(),
): Promise<Token | null> {
  if (account?.provider === SSO_PROVIDER) {
    // The SSO profile carries the provider's id: swap it for the user signIn found or created.
    const linked = sso && account.providerAccountId ? await userForIdentity(sso.issuer, account.providerAccountId) : null;
    if (!linked) return null;
    return {
      ...token,
      id: linked.id,
      sub: linked.id,
      role: linked.role,
      passwordChangedAt: linked.passwordChangedAt?.getTime() ?? 0,
      email: linked.email,
      name: linked.name,
      ssoExpiresAt: now + (sso?.sessionHours ?? 12) * 3_600_000,
    };
  }
  if (user) {
    const u = user as { id: string; role: string; passwordChangedAt: number };
    return { ...token, id: u.id, role: u.role, passwordChangedAt: u.passwordChangedAt };
  }
  // SSO sessions end so the provider is asked again: someone removed there loses access here.
  if (typeof token.ssoExpiresAt === 'number' && now > token.ssoExpiresAt) return null;
  // A password reset (or linking SSO) ends every session issued before it.
  const [current] = await db
    .select({ passwordChangedAt: schema.users.passwordChangedAt })
    .from(schema.users)
    .where(eq(schema.users.id, token.id as string))
    .limit(1);
  if (!current || (current.passwordChangedAt?.getTime() ?? 0) !== ((token.passwordChangedAt as number | undefined) ?? 0)) {
    return null;
  }
  return token;
}
