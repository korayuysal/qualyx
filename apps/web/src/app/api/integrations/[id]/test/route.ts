import { NextResponse } from 'next/server';
import { requireWorkspace } from '@/lib/workspace';
import { getAppBaseUrl, isValidUuid } from '@/lib/http';
import { db } from '@/lib/db';
import { audit } from '@/lib/audit';
import {
  schema,
  decryptSecret,
  sendTestIntegrationNotification,
} from '@qualyx/core';
import { and, eq } from 'drizzle-orm';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const gate = await requireWorkspace(request, 'manage');
  if (!gate.ok) return gate.response;
  const { access } = gate;

  const { id } = await params;
  if (!isValidUuid(id)) {
    return NextResponse.json({ error: 'Integration not found' }, { status: 404 });
  }

  const [row] = await db
    .select()
    .from(schema.integrations)
    .where(and(eq(schema.integrations.id, id), eq(schema.integrations.workspaceId, access.workspace.id)))
    .limit(1);

  if (!row) return NextResponse.json({ error: 'Integration not found' }, { status: 404 });

  let config: Record<string, unknown>;
  try {
    let decrypted: string;
    try {
      decrypted = decryptSecret(row.configEncrypted, undefined, `${row.id}:${row.type}`);
    } catch {
      decrypted = decryptSecret(row.configEncrypted);
    }
    config = JSON.parse(decrypted) as Record<string, unknown>;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to decrypt credentials';
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }

  const appUrl = getAppBaseUrl();
  const outcome = await sendTestIntegrationNotification(
    {
      id: row.id,
      type: row.type,
      name: row.name,
      enabled: row.enabled,
      notifyOn: row.notifyOn,
      config,
    },
    appUrl ? `${appUrl}/integrations` : undefined,
  );

  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .update(schema.integrations)
      .set({
        lastTestedAt: now,
        lastTestStatus: outcome.status === 'sent' ? 'ok' : 'error',
        lastTestError: outcome.error ?? null,
        updatedAt: now,
      })
      .where(and(eq(schema.integrations.id, id), eq(schema.integrations.workspaceId, access.workspace.id)));
    await audit(tx, access, request, {
      action: 'integration.test',
      targetType: 'integration',
      targetId: id,
      metadata: { name: row.name, type: row.type, status: outcome.status },
    });
  });

  return NextResponse.json(
    {
      ok: outcome.status === 'sent',
      status: outcome.status,
      error: outcome.error ?? null,
      testedAt: now.toISOString(),
    },
    { status: outcome.status === 'sent' ? 200 : 502 },
  );
}
