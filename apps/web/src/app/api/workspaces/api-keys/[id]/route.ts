import { NextResponse } from 'next/server';
import { and, eq, isNull } from 'drizzle-orm';
import { schema } from '@qualyx/core';
import { db } from '@/lib/db';
import { isValidUuid } from '@/lib/http';
import { audit } from '@/lib/audit';
import { requireKeyManager } from '@/lib/api-keys';

/** Revoke a key. It stops working at once; the row stays so the audit log can still name it. */
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const gate = await requireKeyManager(request);
  if (!gate.ok) return gate.response;
  const { id } = await params;
  if (!isValidUuid(id)) return NextResponse.json({ error: 'API key not found' }, { status: 404 });

  const revoked = await db.transaction(async (tx) => {
    const rows = await tx
      .update(schema.apiKeys)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(schema.apiKeys.id, id),
          eq(schema.apiKeys.workspaceId, gate.access.workspace.id),
          isNull(schema.apiKeys.revokedAt),
        ),
      )
      .returning({ id: schema.apiKeys.id, name: schema.apiKeys.name, prefix: schema.apiKeys.prefix });
    if (rows[0]) {
      await audit(tx, gate.access, request, {
        action: 'api_key.revoke',
        targetType: 'api_key',
        targetId: id,
        metadata: { name: rows[0].name, prefix: rows[0].prefix },
      });
    }
    return rows;
  });
  if (revoked.length === 0) return NextResponse.json({ error: 'API key not found' }, { status: 404 });
  return NextResponse.json({ success: true });
}
