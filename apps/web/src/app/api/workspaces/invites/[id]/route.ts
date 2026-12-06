import { NextResponse } from 'next/server';
import { and, eq, isNull } from 'drizzle-orm';
import { schema } from '@qualyx/core';
import { db } from '@/lib/db';
import { isValidUuid } from '@/lib/http';
import { requireWorkspace } from '@/lib/workspace';
import { audit } from '@/lib/audit';

/** Withdraw an unused invite. */
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const gate = await requireWorkspace(request, 'manage');
  if (!gate.ok) return gate.response;
  const { id } = await params;
  if (!isValidUuid(id)) return NextResponse.json({ error: 'Invite not found' }, { status: 404 });

  const deleted = await db.transaction(async (tx) => {
    const rows = await tx
      .delete(schema.inviteCodes)
      .where(
        and(
          eq(schema.inviteCodes.id, id),
          eq(schema.inviteCodes.workspaceId, gate.access.workspace.id),
          isNull(schema.inviteCodes.usedBy),
        ),
      )
      .returning({ id: schema.inviteCodes.id, role: schema.inviteCodes.role });
    if (rows[0]) {
      await audit(tx, gate.access, request, {
        action: 'invite.revoke',
        targetType: 'invite',
        targetId: id,
        metadata: { role: rows[0].role },
      });
    }
    return rows;
  });
  if (deleted.length === 0) return NextResponse.json({ error: 'Invite not found' }, { status: 404 });
  return NextResponse.json({ success: true });
}
