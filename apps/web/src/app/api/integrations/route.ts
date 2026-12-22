import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireWorkspace } from '@/lib/workspace';
import { parseJsonBody } from '@/lib/http';
import { db } from '@/lib/db';
import { audit } from '@/lib/audit';
import {
  schema,
  encryptSecret,
  buildIntegrationPreview,
} from '@qualyx/core';
import { desc, eq } from 'drizzle-orm';
import { normalizeChannelConfig, validateChannelConfig } from '@/lib/integrations';

const CreateIntegrationSchema = z.object({
  type: z.enum(['slack', 'teams', 'telegram', 'email', 'sms', 'webhook', 'mailosaur']),
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean().default(true),
  isDefault: z.boolean().default(false),
  notifyOn: z.enum(['failure', 'always', 'success']).default('failure'),
  config: z.record(z.string(), z.unknown()),
});

function serializeIntegration(row: typeof schema.integrations.$inferSelect) {
  return {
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
  };
}

export async function GET(request: Request) {
  const gate = await requireWorkspace(request, 'read');
  if (!gate.ok) return gate.response;
  const { access } = gate;

  const rows = await db
    .select()
    .from(schema.integrations)
    .where(eq(schema.integrations.workspaceId, access.workspace.id))
    .orderBy(desc(schema.integrations.updatedAt));

  return NextResponse.json(rows.map(serializeIntegration));
}

export async function POST(request: Request) {
  const gate = await requireWorkspace(request, 'manage');
  if (!gate.ok) return gate.response;
  const { access } = gate;

  const bodyRes = await parseJsonBody(request);
  if (!bodyRes.ok) return bodyRes.response;

  const parsed = CreateIntegrationSchema.safeParse(bodyRes.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'Invalid integration payload' },
      { status: 400 },
    );
  }

  const normalizedConfig = normalizeChannelConfig(parsed.data.type, parsed.data.config);
  const cfgError = await validateChannelConfig(parsed.data.type, normalizedConfig);
  if (cfgError) {
    return NextResponse.json({ error: cfgError }, { status: 400 });
  }

  const newId = crypto.randomUUID();
  const configEncrypted = encryptSecret(
    JSON.stringify(normalizedConfig),
    undefined,
    `${newId}:${parsed.data.type}`,
  );
  const configPreview = buildIntegrationPreview(parsed.data.type, normalizedConfig);

  const created = await db.transaction(async (tx) => {
    const [row] = await tx
    .insert(schema.integrations)
    .values({
      id: newId,
      workspaceId: access.workspace.id,
      type: parsed.data.type,
      name: parsed.data.name,
      enabled: parsed.data.enabled,
      isDefault: parsed.data.isDefault,
      notifyOn: parsed.data.notifyOn,
      configEncrypted,
      configPreview,
      createdBy: access.userId ?? null,
    })
    .returning();
    await audit(tx, access, request, {
      action: 'integration.create',
      targetType: 'integration',
      targetId: row.id,
      metadata: { name: row.name, type: row.type, isDefault: row.isDefault, enabled: row.enabled },
    });
    return row;
  });

  return NextResponse.json(serializeIntegration(created), { status: 201 });
}
