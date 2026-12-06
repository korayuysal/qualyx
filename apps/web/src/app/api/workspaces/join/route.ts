import { NextResponse } from 'next/server';
import { and, eq, isNull } from 'drizzle-orm';
import { recordAudit, schema } from '@qualyx/core';
import { actorOf } from '@/lib/audit';
import { db } from '@/lib/db';
import { sessionIdentity } from '@/lib/api-auth';
import { isPlainObject, parseJsonBody } from '@/lib/http';
import { WORKSPACE_COOKIE, isUniqueViolation } from '@/lib/workspace';

class InviteTaken extends Error {}

/** A signed-in user joins another workspace with an invite code. */
export async function POST(request: Request) {
  const identity = await sessionIdentity();
  if (!identity.authorized || !identity.userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const userId = identity.userId;

  const bodyRes = await parseJsonBody(request);
  if (!bodyRes.ok) return bodyRes.response;
  const code =
    isPlainObject(bodyRes.data) && typeof bodyRes.data.inviteCode === 'string' ? bodyRes.data.inviteCode.trim() : '';

  const [invite] = code
    ? await db
        .select()
        .from(schema.inviteCodes)
        .where(and(eq(schema.inviteCodes.code, code), isNull(schema.inviteCodes.usedBy)))
        .limit(1)
    : [];
  if (!invite || (invite.expiresAt && invite.expiresAt < new Date())) {
    return NextResponse.json({ error: 'Invalid, expired or already used invite code' }, { status: 400 });
  }

  const [member] = await db
    .select({ role: schema.workspaceMembers.role })
    .from(schema.workspaceMembers)
    .where(and(eq(schema.workspaceMembers.workspaceId, invite.workspaceId), eq(schema.workspaceMembers.userId, userId)))
    .limit(1);
  if (member) {
    return NextResponse.json({ error: 'You are already a member of this workspace' }, { status: 409 });
  }

  try {
    await db.transaction(async (tx) => {
      const claimed = await tx
        .update(schema.inviteCodes)
        .set({ usedBy: userId, usedAt: new Date() })
        .where(and(eq(schema.inviteCodes.id, invite.id), isNull(schema.inviteCodes.usedBy)))
        .returning({ id: schema.inviteCodes.id });
      if (claimed.length === 0) throw new InviteTaken();
      await tx.insert(schema.workspaceMembers).values({ workspaceId: invite.workspaceId, userId, role: invite.role });
      await recordAudit(tx, actorOf(identity, request), {
        workspaceId: invite.workspaceId,
        action: 'member.join',
        targetType: 'user',
        targetId: userId,
        metadata: { role: invite.role, inviteId: invite.id },
      });
    });
  } catch (err) {
    if (err instanceof InviteTaken) {
      return NextResponse.json({ error: 'Invalid, expired or already used invite code' }, { status: 400 });
    }
    // Joined the same workspace with another code at the same moment: the transaction rolled back.
    if (isUniqueViolation(err)) {
      return NextResponse.json({ error: 'You are already a member of this workspace' }, { status: 409 });
    }
    throw err;
  }

  const res = NextResponse.json({ workspaceId: invite.workspaceId, role: invite.role });
  res.cookies.set(WORKSPACE_COOKIE, invite.workspaceId, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 60 * 60 * 24 * 365,
  });
  return res;
}
