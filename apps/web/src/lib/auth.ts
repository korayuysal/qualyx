import NextAuth from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import type { OIDCConfig } from 'next-auth/providers';
import { headers } from 'next/headers';
import { authorizeCredentials } from './credentials';
import { SSO_PROVIDER, passwordLoginEnabled, ssoConfig } from './sso';
import { jwtCallback, signInCallback } from './auth-callbacks';
import { clientIpFromHeaders } from './audit';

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
      return signInCallback(sso, { account, profile }, clientIpFromHeaders(await headers()));
    },
    async jwt({ token, user, account }) {
      return (await jwtCallback(sso, { token, user, account })) as typeof token | null;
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
