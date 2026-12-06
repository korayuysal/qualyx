import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { and, desc, eq, gt, isNull, or } from 'drizzle-orm';
import { isWorkspaceRole, schema } from '@qualyx/core';
import { db } from '@/lib/db';
import { isPlainObject, parseJsonBody } from '@/lib/http';
import { requireWorkspace } from '@/lib/workspace';
import { audit } from '@/lib/audit';

const INVITE_DAYS = 7;

/** Open (unused) invites of the current workspace. */
export async function GET(request: Request) {
  const gate = await requireWorkspace(request, 'manage');
  if (!gate.ok) return gate.response;
  const invites = await db
    .select({
      id: schema.inviteCodes.id,
      code: schema.inviteCodes.code,
      role: schema.inviteCodes.role,
      expiresAt: schema.inviteCodes.expiresAt,
      createdAt: schema.inviteCodes.createdAt,
    })
    .from(schema.inviteCodes)
    .where(and(eq(schema.inviteCodes.workspaceId, gate.access.workspace.id), isNull(schema.inviteCodes.usedBy), or(isNull(schema.inviteCodes.expiresAt), gt(schema.inviteCodes.expiresAt, new Date()))))
    .orderBy(desc(schema.inviteCodes.createdAt));
  return NextResponse.json(invites);
}

/** A single-use code that signs someone up into, or lets a user join, this workspace with the given role. */
export async function POST(request: Request) {
  const gate = await requireWorkspace(request, 'manage');
  if (!gate.ok) return gate.response;
  const bodyRes = await parseJsonBody(request);
  if (!bodyRes.ok) return bodyRes.response;
  const role = isPlainObject(bodyRes.data) ? bodyRes.data.role : undefined;
  if (!isWorkspaceRole(role)) {
    return NextResponse.json({ error: 'role must be admin, editor, runner or viewer' }, { status: 400 });
  }

  const invite = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(schema.inviteCodes)
      .values({
        code: crypto.randomBytes(12).toString('base64url'),
        workspaceId: gate.access.workspace.id,
        role,
        createdBy: gate.access.userId,
        expiresAt: new Date(Date.now() + INVITE_DAYS * 24 * 60 * 60 * 1000),
      })
      .returning();
    // Never the code itself: it is a credential until used.
    await audit(tx, gate.access, request, {
      action: 'invite.create',
      targetType: 'invite',
      targetId: row.id,
      metadata: { role, expiresAt: row.expiresAt?.toISOString() ?? null },
    });
    return row;
  });
  return NextResponse.json(
    { id: invite.id, code: invite.code, role: invite.role, expiresAt: invite.expiresAt },
    { status: 201 },
  );
}
