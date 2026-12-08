import { NextResponse } from 'next/server';
import { requireWorkspace, type AccessResult } from '@/lib/workspace';

/** Keys are managed by signed-in workspace admins only: a leaked key must not be able to make or drop keys. */
export async function requireKeyManager(request: Request): Promise<AccessResult> {
  const gate = await requireWorkspace(request, 'manage');
  if (!gate.ok) return gate;
  if (gate.access.mode !== 'session') {
    return { ok: false, response: NextResponse.json({ error: 'Sign in to manage API keys' }, { status: 403 }) };
  }
  return gate;
}
