import { NextResponse } from 'next/server';
import { verifyApiOrSession } from '@/lib/api-auth';
import { isPlainObject, parseJsonBody } from '@/lib/http';
import { WORKSPACE_COOKIE, resolveWorkspaceAccess } from '@/lib/workspace';

/** Remember which workspace the dashboard shows. Only workspaces the user can open are accepted. */
export async function POST(request: Request) {
  const identity = await verifyApiOrSession(request);
  if (!identity.authorized) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const bodyRes = await parseJsonBody(request);
  if (!bodyRes.ok) return bodyRes.response;
  const requested =
    isPlainObject(bodyRes.data) && typeof bodyRes.data.workspaceId === 'string' ? bodyRes.data.workspaceId : '';

  const access = requested ? await resolveWorkspaceAccess(identity, requested) : null;
  if (!access || access.workspace.id !== requested) {
    return NextResponse.json({ error: 'Workspace not found' }, { status: 404 });
  }

  const res = NextResponse.json({ workspace: access.workspace, role: access.role });
  res.cookies.set(WORKSPACE_COOKIE, access.workspace.id, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 60 * 60 * 24 * 365,
  });
  return res;
}
