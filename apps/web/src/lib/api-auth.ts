import crypto from 'node:crypto';
import { auth } from '@/lib/auth';

export interface ApiAuthResult {
  authorized: boolean;
  mode: 'api_key' | 'session' | 'none';
  userId?: string;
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
      return { authorized: true, mode: 'api_key' };
    }
  }

  try {
    const session = await auth();
    if (session?.user) {
      return { authorized: true, mode: 'session', userId: session.user.id };
    }
  } catch {
    // ignore session errors for API-key callers
  }

  return { authorized: false, mode: 'none' };
}

export function getScreenshotsRoot(): string {
  return process.env.QUALYX_SCREENSHOTS_DIR || '/var/lib/qualyx/screenshots';
}
