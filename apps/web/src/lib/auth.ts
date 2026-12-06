import NextAuth from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import { eq } from 'drizzle-orm';
import { db } from './db';
import { schema } from '@qualyx/core';
import { authorizeCredentials } from './credentials';

export const { handlers, signIn, signOut, auth } = NextAuth({
  providers: [
    Credentials({
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
      },
      authorize: authorizeCredentials,
    }),
  ],
  session: { strategy: 'jwt' },
  callbacks: {
    async jwt({ token, user }) {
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
  },
});
