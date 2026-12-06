import { eq } from 'drizzle-orm';
import { schema } from '@qualyx/core';
import { db } from './db';
import { SSO_PROVIDER, resolveSsoUser, userForIdentity, type SsoConfig } from './sso';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const userinfoEndpoints = new Map<string, string | null>();

/**
 * The claims from the provider's userinfo endpoint, for providers that leave the email out of the ID token. Only
 * when they are about the same subject, or another account's claims could be passed off as this one's.
 */
export async function fetchUserinfo(
  sso: SsoConfig,
  accessToken: string,
  subject: string,
  fetchFn: Fetch = fetch,
): Promise<Record<string, unknown> | null> {
  try {
    if (!userinfoEndpoints.has(sso.issuer)) {
      const res = await fetchFn(`${sso.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`, {
        signal: AbortSignal.timeout(5_000),
      });
      const doc = res.ok ? ((await res.json()) as { userinfo_endpoint?: unknown }) : {};
      if (!res.ok) return null; // not cached: try again next time
      userinfoEndpoints.set(sso.issuer, typeof doc.userinfo_endpoint === 'string' ? doc.userinfo_endpoint : null);
    }
    const endpoint = userinfoEndpoints.get(sso.issuer);
    if (!endpoint) return null;
    const res = await fetchFn(endpoint, {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const claims = (await res.json()) as Record<string, unknown>;
    return claims && String(claims.sub) === subject ? claims : null;
  } catch {
    return null;
  }
}

/** Auth.js signIn callback: true to go on, or the login page with the reason SSO was refused. */
export async function signInCallback(
  sso: SsoConfig | null,
  {
    account,
    profile,
  }: { account?: { provider?: string; access_token?: string } | null; profile?: Record<string, unknown> | null },
  ip: string | null,
  fetchFn?: Fetch,
): Promise<boolean | string> {
  if (account?.provider !== SSO_PROVIDER) return true;
  if (!sso || !profile?.sub) return '/login?error=sso_failed';
  const subject = String(profile.sub);
  let claims = profile;
  if (typeof profile.email !== 'string' && account.access_token) {
    // Email and its verified flag come together from one source, never mixed.
    const info = await fetchUserinfo(sso, account.access_token, subject, fetchFn);
    if (info) claims = { ...info, sub: subject, name: profile.name ?? info.name };
  }
  const result = await resolveSsoUser(
    {
      subject,
      email: typeof claims.email === 'string' ? claims.email : null,
      emailVerified: claims.email_verified,
      name: typeof claims.name === 'string' ? claims.name : null,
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
