import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireWorkspace } from '@/lib/workspace';
import { isValidUuid, parseJsonBody } from '@/lib/http';
import { db } from '@/lib/db';
import { schema, encryptSecret, buildIntegrationPreview, changedFields } from '@qualyx/core';
import { audit } from '@/lib/audit';
import { and, eq, sql } from 'drizzle-orm';
import { normalizeChannelConfig, validateChannelConfig } from '@/lib/integrations';

const PatchIntegrationSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  notifyOn: z.enum(['failure', 'always', 'success']).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const gate = await requireWorkspace(request, 'read');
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
  const gate = await requireWorkspace(request, 'manage');
  if (!gate.ok) return gate.response;
  const { access } = gate;

  const { id } = await params;
  if (!isValidUuid(id)) {
    return NextResponse.json({ error: 'Integration not found' }, { status: 404 });
  }

  const [existing] = await db
    .select()
    .from(schema.integrations)
    .where(and(eq(schema.integrations.id, id), eq(schema.integrations.workspaceId, access.workspace.id)))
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

  const updated = await db.transaction(async (tx) => {
    const where = and(eq(schema.integrations.id, id), eq(schema.integrations.workspaceId, access.workspace.id));
    // Read again under a lock, so a concurrent change cannot make the logged field list wrong.
    const [before] = await tx.select().from(schema.integrations).where(where).for('update');
    if (!before) return null;
    const [row] = await tx.update(schema.integrations).set(updates).where(where).returning();
    // Only field names: the config holds secrets.
    const changed = changedFields(before, updates, ['updatedAt', 'configEncrypted', 'configPreview']);
    if (parsed.data.config !== undefined) changed.push('config');
    if (changed.length > 0) {
      await audit(tx, access, request, {
        action: 'integration.update',
        targetType: 'integration',
        targetId: id,
        metadata: { name: row.name, type: row.type, changed },
      });
    }
    return row;
  });
  if (!updated) return NextResponse.json({ error: 'Integration not found' }, { status: 404 });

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
  const gate = await requireWorkspace(request, 'manage');
  if (!gate.ok) return gate.response;
  const { access } = gate;

  const { id } = await params;
  if (!isValidUuid(id)) {
    return NextResponse.json({ error: 'Integration not found' }, { status: 404 });
  }

  const found = await db.transaction(async (tx) => {
    const deleted = await tx
      .delete(schema.integrations)
      .where(and(eq(schema.integrations.id, id), eq(schema.integrations.workspaceId, access.workspace.id)))
      .returning({ id: schema.integrations.id, name: schema.integrations.name, type: schema.integrations.type });
    if (deleted.length === 0) return false;
    // Clean up any dangling references in scenario/schedule channel arrays
    const scenarios = await tx.execute<{ id: string }>(
      sql`UPDATE scenarios SET notification_channel_ids = (notification_channel_ids - ${id}) WHERE workspace_id = ${access.workspace.id} AND notification_channel_ids ? ${id} RETURNING id`,
    );
    const schedules = await tx.execute<{ id: string }>(
      sql`UPDATE schedules SET notification_channel_ids = (notification_channel_ids - ${id}) WHERE workspace_id = ${access.workspace.id} AND notification_channel_ids ? ${id} RETURNING id`,
    );
    await audit(tx, access, request, {
      action: 'integration.delete',
      targetType: 'integration',
      targetId: id,
      metadata: {
        name: deleted[0].name,
        type: deleted[0].type,
        removedFromScenarioIds: scenarios.rows.map((r) => r.id),
        removedFromScheduleIds: schedules.rows.map((r) => r.id),
      },
    });
    return true;
  });
  if (!found) return NextResponse.json({ error: 'Integration not found' }, { status: 404 });

  return NextResponse.json({ success: true });
}
