import bcryptjs from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { recordAudit, schema } from '@qualyx/core';
import { db } from './db';
import { clientIp } from './audit';
import { passwordLoginEnabled } from './sso';

/**
 * Sign-ins are logged outside any workspace. Failures only for existing accounts, and without what was typed:
 * a password pasted into the email field must not be kept for a year, and made-up emails must not fill the log.
 * A failed audit write must not lock everyone out.
 */
async function logSignIn(ok: boolean, userId: string | null, ip: string | null) {
  if (!userId) return;
  try {
    await recordAudit(db, { type: 'user', userId: ok ? userId : null, ip }, {
      workspaceId: null,
      action: ok ? 'user.login' : 'user.login_failed',
      targetType: 'user',
      targetId: userId,
      metadata: { method: 'password' },
    });
  } catch (err) {
    console.error('[audit] could not log a sign-in:', err);
  }
}

/** Email and password check for the credentials provider; every attempt is logged. */
export async function authorizeCredentials(credentials: Partial<Record<string, unknown>> | undefined, request: unknown) {
  if (!credentials?.email || !credentials?.password || !passwordLoginEnabled()) return null;
  const email = String(credentials.email);
  const ip = request instanceof Request ? clientIp(request) : null;

  const [user] = await db.select().from(schema.users).where(eq(schema.users.email, email)).limit(1);
  // SSO-only users have no password.
  const valid = user?.passwordHash ? await bcryptjs.compare(String(credentials.password), user.passwordHash) : false;
  await logSignIn(valid, user?.id ?? null, ip);
  if (!user || !valid) return null;

  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    passwordChangedAt: user.passwordChangedAt?.getTime() ?? 0,
  };
}
