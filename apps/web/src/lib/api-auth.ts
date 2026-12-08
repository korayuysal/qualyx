import crypto from 'node:crypto';
import { auth } from '@/lib/auth';
import { db } from '@/lib/db';
import { API_KEY_PREFIX, hashApiKey, looksLikeApiKey, schema, type WorkspaceRole } from '@qualyx/core';
import { and, eq, gt, isNull, lt, or } from 'drizzle-orm';

export interface ApiAuthResult {
  authorized: boolean;
  mode: 'api_key' | 'session' | 'none';
  userId?: string;
  /** Platform role: 'admin' opens and manages every workspace. Workspace API keys have none. */
  role?: 'admin' | 'member';
  /** A workspace API key: it can only act in its own workspace, with its own role. */
  apiKey?: { id: string; workspaceId: string; role: WorkspaceRole };
}

/** last_used_at is written at most this often per key, so busy keys do not write on every request. */
const LAST_USED_RESOLUTION_MS = 60_000;

async function workspaceKeyIdentity(key: string): Promise<ApiAuthResult> {
  const now = new Date();
  const [row] = await db
    .select({ id: schema.apiKeys.id, workspaceId: schema.apiKeys.workspaceId, role: schema.apiKeys.role })
    .from(schema.apiKeys)
    .where(
      and(
        eq(schema.apiKeys.keyHash, hashApiKey(key)),
        isNull(schema.apiKeys.revokedAt),
        or(isNull(schema.apiKeys.expiresAt), gt(schema.apiKeys.expiresAt, now)),
      ),
    )
    .limit(1);
  if (!row) return { authorized: false, mode: 'none' };

  await db
    .update(schema.apiKeys)
    .set({ lastUsedAt: now })
    .where(
      and(
        eq(schema.apiKeys.id, row.id),
        or(
          isNull(schema.apiKeys.lastUsedAt),
          lt(schema.apiKeys.lastUsedAt, new Date(now.getTime() - LAST_USED_RESOLUTION_MS)),
        ),
      ),
    );
  return { authorized: true, mode: 'api_key', apiKey: row };
}

export async function verifyApiOrSession(request: Request): Promise<ApiAuthResult> {
  const configuredKey = (process.env.QUALYX_API_KEY || '').trim();
  const authHeader = request.headers.get('authorization') || '';
  const bearer = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : (request.headers.get('x-api-key') || '').trim();

  // A wrong, malformed, revoked or expired workspace key is refused outright, even next to a valid session cookie.
  if (bearer.startsWith(API_KEY_PREFIX)) {
    return looksLikeApiKey(bearer) ? workspaceKeyIdentity(bearer) : { authorized: false, mode: 'none' };
  }

  // The server-wide key (QUALYX_API_KEY) acts as a platform admin. Kept for existing setups; prefer workspace keys.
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
