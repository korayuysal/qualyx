import { NextResponse } from 'next/server';
import { isAdminIdentity, verifyApiOrSession } from '@/lib/api-auth';
import { getAppBaseUrl, isValidUuid } from '@/lib/http';
import { db } from '@/lib/db';
import {
  schema,
  decryptSecret,
  sendTestIntegrationNotification,
} from '@qualyx/core';
import { eq } from 'drizzle-orm';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const identity = await verifyApiOrSession(request);
  if (!identity.authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!isAdminIdentity(identity)) {
    return NextResponse.json({ error: 'Admin role required to test integrations' }, { status: 403 });
  }

  const { id } = await params;
  if (!isValidUuid(id)) {
    return NextResponse.json({ error: 'Integration not found' }, { status: 404 });
  }

  const [row] = await db
    .select()
    .from(schema.integrations)
    .where(eq(schema.integrations.id, id))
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
  await db
    .update(schema.integrations)
    .set({
      lastTestedAt: now,
      lastTestStatus: outcome.status === 'sent' ? 'ok' : 'error',
      lastTestError: outcome.error ?? null,
      updatedAt: now,
    })
    .where(eq(schema.integrations.id, id));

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
