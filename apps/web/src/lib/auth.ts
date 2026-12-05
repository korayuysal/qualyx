import NextAuth from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import bcryptjs from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { db } from './db';
import { schema } from '@qualyx/core';

export const { handlers, signIn, signOut, auth } = NextAuth({
  providers: [
    Credentials({
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
      },
      async authorize(credentials) {
        if (!credentials?.email || !credentials?.password) return null;

        const [user] = await db
          .select()
          .from(schema.users)
          .where(eq(schema.users.email, credentials.email as string))
          .limit(1);

        if (!user) return null;

        const valid = await bcryptjs.compare(
          credentials.password as string,
          user.passwordHash
        );

        if (!valid) return null;

        return {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          passwordChangedAt: user.passwordChangedAt?.getTime() ?? 0,
        };
      },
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
