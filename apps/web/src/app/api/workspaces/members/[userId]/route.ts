import { NextResponse } from 'next/server';
import { and, eq, sql } from 'drizzle-orm';
import { isWorkspaceRole, schema, type WorkspaceRole } from '@qualyx/core';
import { db } from '@/lib/db';
import { isPlainObject, isValidUuid, parseJsonBody } from '@/lib/http';
import { requireWorkspace, type WorkspaceAccess } from '@/lib/workspace';
import { audit } from '@/lib/audit';

class LastAdmin extends Error {}
class NotMember extends Error {}

/**
 * Change or remove a membership, refusing to leave the workspace without an admin. The workspace row
 * is locked so two admins demoting each other at the same time cannot both succeed.
 */
async function changeMember(access: WorkspaceAccess, request: Request, userId: string, role: WorkspaceRole | null) {
  const workspaceId = access.workspace.id;
  return db.transaction(async (tx) => {
    await tx.select({ id: schema.workspaces.id }).from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).for('update');
    const where = and(eq(schema.workspaceMembers.workspaceId, workspaceId), eq(schema.workspaceMembers.userId, userId));
    const [member] = await tx.select({ role: schema.workspaceMembers.role }).from(schema.workspaceMembers).where(where);
    if (!member) throw new NotMember();
    if (member.role === 'admin' && role !== 'admin') {
      const [{ admins }] = await tx
        .select({ admins: sql<number>`count(*)::int` })
        .from(schema.workspaceMembers)
        .where(and(eq(schema.workspaceMembers.workspaceId, workspaceId), eq(schema.workspaceMembers.role, 'admin')));
      if (admins <= 1) throw new LastAdmin();
    }
    if (role === member.role) return; // nothing to change or log
    if (role) await tx.update(schema.workspaceMembers).set({ role }).where(where);
    else await tx.delete(schema.workspaceMembers).where(where);
    await audit(tx, access, request, {
      action: role ? 'member.role_change' : 'member.remove',
      targetType: 'user',
      targetId: userId,
      metadata: role ? { from: member.role, to: role } : { role: member.role },
    });
  });
}

async function respond(work: Promise<void>, body: Record<string, unknown>) {
  try {
    await work;
    return NextResponse.json(body);
  } catch (err) {
    if (err instanceof NotMember) return NextResponse.json({ error: 'Member not found' }, { status: 404 });
    if (err instanceof LastAdmin) {
      return NextResponse.json({ error: 'A workspace needs at least one admin' }, { status: 409 });
    }
    throw err;
  }
}

export async function PATCH(request: Request, { params }: { params: Promise<{ userId: string }> }) {
  const gate = await requireWorkspace(request, 'manage');
  if (!gate.ok) return gate.response;
  const { userId } = await params;
  if (!isValidUuid(userId)) return NextResponse.json({ error: 'Member not found' }, { status: 404 });

  const bodyRes = await parseJsonBody(request);
  if (!bodyRes.ok) return bodyRes.response;
  const role = isPlainObject(bodyRes.data) ? bodyRes.data.role : undefined;
  if (!isWorkspaceRole(role)) {
    return NextResponse.json({ error: 'role must be admin, editor, runner or viewer' }, { status: 400 });
  }
  return respond(changeMember(gate.access, request, userId, role), { userId, role });
}

export async function DELETE(request: Request, { params }: { params: Promise<{ userId: string }> }) {
  const gate = await requireWorkspace(request, 'manage');
  if (!gate.ok) return gate.response;
  const { userId } = await params;
  if (!isValidUuid(userId)) return NextResponse.json({ error: 'Member not found' }, { status: 404 });
  return respond(changeMember(gate.access, request, userId, null), { success: true });
}
