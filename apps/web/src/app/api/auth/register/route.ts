import { NextResponse } from 'next/server';
import bcryptjs from 'bcryptjs';
import { eq, and, isNull } from 'drizzle-orm';
import { db } from '@/lib/db';
import { isPlainObject, parseJsonBody } from '@/lib/http';
import { recordAudit, schema, validateNewPassword } from '@qualyx/core';
import { clientIp } from '@/lib/audit';
import { passwordLoginEnabled } from '@/lib/sso';

class InviteTaken extends Error {}

export async function POST(request: Request) {
  if (!passwordLoginEnabled()) {
    return NextResponse.json(
      { error: 'Accounts are created through single sign-on: sign in with SSO, then enter the invite code' },
      { status: 403 },
    );
  }
  const bodyRes = await parseJsonBody(request);
  if (!bodyRes.ok) return bodyRes.response;
  const body = isPlainObject(bodyRes.data) ? bodyRes.data : {};
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const email = str(body.email);
  const name = str(body.name);
  const inviteCode = str(body.inviteCode);
  const password = typeof body.password === 'string' ? body.password : '';

  if (!email || !password || !name || !inviteCode) {
    return NextResponse.json({ error: 'All fields are required' }, { status: 400 });
  }
  const passwordError = validateNewPassword(password);
  if (passwordError) return NextResponse.json({ error: passwordError }, { status: 400 });

  const [invite] = await db
    .select()
    .from(schema.inviteCodes)
    .where(and(eq(schema.inviteCodes.code, inviteCode), isNull(schema.inviteCodes.usedBy)))
    .limit(1);

  if (!invite) {
    return NextResponse.json({ error: 'Invalid or already used invite code' }, { status: 400 });
  }
  if (invite.expiresAt && invite.expiresAt < new Date()) {
    return NextResponse.json({ error: 'Invite code has expired' }, { status: 400 });
  }

  const [existing] = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.email, email))
    .limit(1);
  if (existing) {
    return NextResponse.json(
      { error: 'Email already registered. Sign in and join the workspace with this code instead.' },
      { status: 400 },
    );
  }

  const passwordHash = await bcryptjs.hash(password, 12);
  try {
    const user = await db.transaction(async (tx) => {
      const [created] = await tx.insert(schema.users).values({ email, name, passwordHash }).returning();
      // Claim the invite only if nobody else did in the meantime; otherwise roll back the new user.
      const claimed = await tx
        .update(schema.inviteCodes)
        .set({ usedBy: created.id, usedAt: new Date() })
        .where(and(eq(schema.inviteCodes.id, invite.id), isNull(schema.inviteCodes.usedBy)))
        .returning({ id: schema.inviteCodes.id });
      if (claimed.length === 0) throw new InviteTaken();
      await tx
        .insert(schema.workspaceMembers)
        .values({ workspaceId: invite.workspaceId, userId: created.id, role: invite.role });
      await recordAudit(tx, { type: 'user', userId: created.id, ip: clientIp(request) }, {
        workspaceId: invite.workspaceId,
        action: 'user.register',
        targetType: 'user',
        targetId: created.id,
        metadata: { email, role: invite.role, inviteId: invite.id },
      });
      return created;
    });
    return NextResponse.json({ success: true, userId: user.id });
  } catch (err) {
    if (err instanceof InviteTaken) {
      return NextResponse.json({ error: 'Invalid or already used invite code' }, { status: 400 });
    }
    throw err;
  }
}
