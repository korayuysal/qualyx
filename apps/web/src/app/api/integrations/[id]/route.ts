import { NextResponse } from 'next/server';
import { z } from 'zod';
import { isAdminIdentity, verifyApiOrSession } from '@/lib/api-auth';
import { isValidUuid, parseJsonBody } from '@/lib/http';
import { db } from '@/lib/db';
import { schema, encryptSecret, buildIntegrationPreview } from '@qualyx/core';
import { eq, sql } from 'drizzle-orm';
import { normalizeChannelConfig, validateChannelConfig } from '@/lib/integrations';

const PatchIntegrationSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  notifyOn: z.enum(['failure', 'always', 'success']).optional(),
  config: z.record(z.unknown()).optional(),
});

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const identity = await verifyApiOrSession(request);
  if (!identity.authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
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

  return NextResponse.json({
    id: row.id,
    type: row.type,
    name: row.name,
    enabled: row.enabled,
    isDefault: row.isDefault,
    notifyOn: row.notifyOn,
    configPreview: row.configPreview,
    lastTestedAt: row.lastTestedAt?.toISOString() ?? null,
    lastTestStatus: row.lastTestStatus ?? null,
    lastTestError: row.lastTestError ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const identity = await verifyApiOrSession(request);
  if (!identity.authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!isAdminIdentity(identity)) {
    return NextResponse.json({ error: 'Admin role required to manage integrations' }, { status: 403 });
  }

  const { id } = await params;
  if (!isValidUuid(id)) {
    return NextResponse.json({ error: 'Integration not found' }, { status: 404 });
  }

  const [existing] = await db
    .select()
    .from(schema.integrations)
    .where(eq(schema.integrations.id, id))
    .limit(1);

  if (!existing) return NextResponse.json({ error: 'Integration not found' }, { status: 404 });

  const bodyRes = await parseJsonBody(request);
  if (!bodyRes.ok) return bodyRes.response;

  const parsed = PatchIntegrationSchema.safeParse(bodyRes.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'Invalid update payload' },
      { status: 400 },
    );
  }

  const updates: Partial<typeof schema.integrations.$inferInsert> = {
    updatedAt: new Date(),
  };

  if (parsed.data.name !== undefined) updates.name = parsed.data.name;
  if (parsed.data.enabled !== undefined) updates.enabled = parsed.data.enabled;
  if (parsed.data.isDefault !== undefined) updates.isDefault = parsed.data.isDefault;
  if (parsed.data.notifyOn !== undefined) updates.notifyOn = parsed.data.notifyOn;

  if (parsed.data.config !== undefined) {
    const normalized = normalizeChannelConfig(existing.type, parsed.data.config);
    const err = await validateChannelConfig(existing.type, normalized);
    if (err) return NextResponse.json({ error: err }, { status: 400 });
    updates.configEncrypted = encryptSecret(
      JSON.stringify(normalized),
      undefined,
      `${existing.id}:${existing.type}`,
    );
    updates.configPreview = buildIntegrationPreview(existing.type, normalized);
  }

  const [updated] = await db
    .update(schema.integrations)
    .set(updates)
    .where(eq(schema.integrations.id, id))
    .returning();

  return NextResponse.json({
    id: updated.id,
    type: updated.type,
    name: updated.name,
    enabled: updated.enabled,
    isDefault: updated.isDefault,
    notifyOn: updated.notifyOn,
    configPreview: updated.configPreview,
    lastTestedAt: updated.lastTestedAt?.toISOString() ?? null,
    lastTestStatus: updated.lastTestStatus ?? null,
    lastTestError: updated.lastTestError ?? null,
    updatedAt: updated.updatedAt.toISOString(),
  });
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const identity = await verifyApiOrSession(request);
  if (!identity.authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!isAdminIdentity(identity)) {
    return NextResponse.json({ error: 'Admin role required to delete integrations' }, { status: 403 });
  }

  const { id } = await params;
  if (!isValidUuid(id)) {
    return NextResponse.json({ error: 'Integration not found' }, { status: 404 });
  }

  await db.transaction(async (tx) => {
    await tx.delete(schema.integrations).where(eq(schema.integrations.id, id));
    // Clean up any dangling references in scenario/schedule channel arrays
    await tx.execute(
      sql`UPDATE scenarios SET notification_channel_ids = (notification_channel_ids - ${id}) WHERE notification_channel_ids ? ${id}`,
    );
    await tx.execute(
      sql`UPDATE schedules SET notification_channel_ids = (notification_channel_ids - ${id}) WHERE notification_channel_ids ? ${id}`,
    );
  });

  return NextResponse.json({ success: true });
}
