import NextAuth from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import type { OIDCConfig } from 'next-auth/providers';
import { headers } from 'next/headers';
import { eq } from 'drizzle-orm';
import { db } from './db';
import { schema } from '@qualyx/core';
import { authorizeCredentials } from './credentials';
import { SSO_PROVIDER, passwordLoginEnabled, resolveSsoUser, ssoConfig, userForIdentity } from './sso';

type Claims = Record<string, unknown> & { sub: string };

const sso = ssoConfig();

function oidcProvider(config: NonNullable<typeof sso>): OIDCConfig<Claims> {
  return {
    id: SSO_PROVIDER,
    name: config.displayName,
    type: 'oidc',
    issuer: config.issuer,
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    checks: ['pkce', 'state', 'nonce'],
    authorization: { params: { scope: 'openid email profile' } },
    profile(claims) {
      return {
        id: claims.sub,
        email: typeof claims.email === 'string' ? claims.email : null,
        name: typeof claims.name === 'string' ? claims.name : null,
      };
    },
  };
}

async function requestIp(): Promise<string | null> {
  try {
    const h = await headers();
    return h.get('x-forwarded-for')?.split(',')[0]?.trim() || h.get('x-real-ip')?.trim() || null;
  } catch {
    return null;
  }
}

export const { handlers, signIn, signOut, auth } = NextAuth({
  providers: [
    ...(passwordLoginEnabled()
      ? [
          Credentials({
            credentials: {
              email: { label: 'Email', type: 'email' },
              password: { label: 'Password', type: 'password' },
            },
            authorize: authorizeCredentials,
          }),
        ]
      : []),
    ...(sso ? [oidcProvider(sso)] : []),
  ],
  session: { strategy: 'jwt' },
  callbacks: {
    async signIn({ account, profile }) {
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
        { ip: await requestIp() },
      );
      return result.ok ? true : `/login?error=sso_${result.reason}`;
    },
    async jwt({ token, user, account }) {
      if (account?.provider === SSO_PROVIDER) {
        // The SSO profile carries the provider's id: swap it for the user signIn found or created.
        const linked = await userForIdentity(account.providerAccountId);
        if (!linked) return null;
        token.id = linked.id;
        token.role = linked.role;
        token.passwordChangedAt = linked.passwordChangedAt?.getTime() ?? 0;
        token.email = linked.email;
        token.name = linked.name;
        return token;
      }
      if (user) {
        token.id = user.id;
        token.role = (user as { role: string }).role;
        token.passwordChangedAt = (user as { passwordChangedAt: number }).passwordChangedAt;
        return token;
      }
      // A password reset ends every session issued before it; returning null clears the cookie.
      const [current] = await db
        .select({ passwordChangedAt: schema.users.passwordChangedAt })
        .from(schema.users)
        .where(eq(schema.users.id, token.id as string))
        .limit(1);
      if (!current || (current.passwordChangedAt?.getTime() ?? 0) !== (token.passwordChangedAt ?? 0)) {
        return null;
      }
      return token;
    },
    async session({ session, token }) {
      if (session.user) {
        session.user.id = token.id as string;
        (session.user as unknown as { role: string }).role = token.role as string;
      }
      return session;
    },
  },
  pages: {
    signIn: '/login',
    error: '/login',
  },
});
