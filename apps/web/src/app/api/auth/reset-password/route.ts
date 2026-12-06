import { NextResponse } from 'next/server';
import { resetPassword } from '@qualyx/core';
import { isPlainObject, parseJsonBody } from '@/lib/http';
import { passwordResetDeps } from '@/lib/password-reset';

export async function POST(request: Request) {
  const body = await parseJsonBody<{ token?: unknown; password?: unknown }>(request);
  if (!body.ok) return body.response;
  if (!isPlainObject(body.data)) {
    return NextResponse.json({ error: 'Expected a JSON object' }, { status: 400 });
  }

  const result = await resetPassword(body.data.token, body.data.password, passwordResetDeps(request));
  if (!result.ok) {
    return NextResponse.json({ error: result.message }, { status: 400 });
  }
  return NextResponse.json({ ok: true });
}
