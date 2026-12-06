import crypto from 'node:crypto';
import { auth } from '@/lib/auth';
import { db } from '@/lib/db';
import { schema } from '@qualyx/core';
import { eq } from 'drizzle-orm';

export interface ApiAuthResult {
  authorized: boolean;
  mode: 'api_key' | 'session' | 'none';
  userId?: string;
  role?: 'admin' | 'member';
}

export async function verifyApiOrSession(request: Request): Promise<ApiAuthResult> {
  const configuredKey = (process.env.QUALYX_API_KEY || '').trim();
  const authHeader = request.headers.get('authorization') || '';
  const bearer = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : (request.headers.get('x-api-key') || '').trim();

  if (configuredKey && bearer) {
    const a = Buffer.from(bearer);
    const b = Buffer.from(configuredKey);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return { authorized: true, mode: 'api_key', role: 'admin' };
    }
  }

  return sessionIdentity();
}

/** The signed-in user, for server components and routes that do not take API keys. */
export async function sessionIdentity(): Promise<ApiAuthResult> {
  try {
    const session = await auth();
    if (session?.user?.id) {
      let role: 'admin' | 'member' = 'member';
      try {
        const [u] = await db
          .select({ role: schema.users.role })
          .from(schema.users)
          .where(eq(schema.users.id, session.user.id))
          .limit(1);
        if (u?.role === 'admin') role = 'admin';
      } catch {
        // Default to least-privilege member if lookup fails
      }
      return { authorized: true, mode: 'session', userId: session.user.id, role };
    }
  } catch {
    // ignore session errors for API-key callers
  }

  return { authorized: false, mode: 'none' };
}

export function getScreenshotsRoot(): string {
  return process.env.QUALYX_SCREENSHOTS_DIR || '/var/lib/qualyx/screenshots';
}
