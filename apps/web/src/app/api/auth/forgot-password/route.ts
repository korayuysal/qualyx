import { NextResponse } from 'next/server';
import { requestPasswordReset } from '@qualyx/core';
import { isPlainObject, parseJsonBody } from '@/lib/http';
import { passwordResetDeps } from '@/lib/password-reset';
import { passwordLoginEnabled } from '@/lib/sso';

export async function POST(request: Request) {
  if (!passwordLoginEnabled()) {
    return NextResponse.json({ error: 'Passwords are not used here: sign in with single sign-on' }, { status: 403 });
  }
  const body = await parseJsonBody<{ email?: unknown }>(request);
  if (!body.ok) return body.response;
  if (!isPlainObject(body.data)) {
    return NextResponse.json({ error: 'Expected a JSON object' }, { status: 400 });
  }

  // Not awaited and the same answer either way: neither the response nor its timing reveals whether the account exists.
  requestPasswordReset(body.data.email, passwordResetDeps(request)).catch((err) => {
    console.error('[qualyx:password-reset] request failed:', err instanceof Error ? err.message : err);
  });

  return NextResponse.json({ ok: true });
}
