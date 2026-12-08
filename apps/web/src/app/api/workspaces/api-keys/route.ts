import { NextResponse } from 'next/server';
import { and, count, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { generateApiKey, isWorkspaceRole, schema } from '@qualyx/core';
import { db } from '@/lib/db';
import { isPlainObject, parseJsonBody } from '@/lib/http';
import { requireKeyManager } from '@/lib/api-keys';
import { audit } from '@/lib/audit';

const MAX_ACTIVE_KEYS = 20;
const MAX_EXPIRY_DAYS = 365;

/** The workspace's keys, newest first. The key itself is never returned again. */
export async function GET(request: Request) {
  const gate = await requireKeyManager(request);
  if (!gate.ok) return gate.response;
  const keys = await db
    .select({
      id: schema.apiKeys.id,
      name: schema.apiKeys.name,
      prefix: schema.apiKeys.prefix,
      role: schema.apiKeys.role,
      createdAt: schema.apiKeys.createdAt,
      lastUsedAt: schema.apiKeys.lastUsedAt,
      expiresAt: schema.apiKeys.expiresAt,
      revokedAt: schema.apiKeys.revokedAt,
    })
    .from(schema.apiKeys)
    .where(eq(schema.apiKeys.workspaceId, gate.access.workspace.id))
    .orderBy(desc(schema.apiKeys.createdAt));
  return NextResponse.json(keys);
}

/** Create a key with a role in this workspace. The response is the only time the key is shown. */
export async function POST(request: Request) {
  const gate = await requireKeyManager(request);
  if (!gate.ok) return gate.response;
  const bodyRes = await parseJsonBody(request);
  if (!bodyRes.ok) return bodyRes.response;
  const body = isPlainObject(bodyRes.data) ? bodyRes.data : {};

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 80) {
    return NextResponse.json({ error: 'Give the key a name of up to 80 characters' }, { status: 400 });
  }
  if (!isWorkspaceRole(body.role)) {
    return NextResponse.json({ error: 'role must be admin, editor, runner or viewer' }, { status: 400 });
  }
  const role = body.role;
  const days = body.expires_in_days;
  if (days !== undefined && days !== null && !(Number.isInteger(days) && (days as number) >= 1 && (days as number) <= MAX_EXPIRY_DAYS)) {
    return NextResponse.json({ error: `expires_in_days must be a whole number from 1 to ${MAX_EXPIRY_DAYS}` }, { status: 400 });
  }
  const expiresAt = typeof days === 'number' ? new Date(Date.now() + days * 24 * 60 * 60 * 1000) : null;

  const workspaceId = gate.access.workspace.id;
  const created = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'qualyx-api-keys:' + workspaceId}))`);
    const [{ active }] = await tx
      .select({ active: count() })
      .from(schema.apiKeys)
      .where(
        and(
          eq(schema.apiKeys.workspaceId, workspaceId),
          isNull(schema.apiKeys.revokedAt),
          or(isNull(schema.apiKeys.expiresAt), gt(schema.apiKeys.expiresAt, new Date())),
        ),
      );
    if (active >= MAX_ACTIVE_KEYS) return null;

    const { key, prefix, hash } = generateApiKey();
    const [row] = await tx
      .insert(schema.apiKeys)
      .values({ workspaceId, name, prefix, keyHash: hash, role, expiresAt, createdBy: gate.access.userId })
      .returning();
    // Never the key itself.
    await audit(tx, gate.access, request, {
      action: 'api_key.create',
      targetType: 'api_key',
      targetId: row.id,
      metadata: { name, role, prefix, expiresAt: expiresAt?.toISOString() ?? null },
    });
    return { row, key };
  });
  if (!created) {
    return NextResponse.json(
      { error: `This workspace already has ${MAX_ACTIVE_KEYS} active keys; revoke one first` },
      { status: 409 },
    );
  }

  const { row, key } = created;
  return NextResponse.json(
    { id: row.id, name: row.name, prefix: row.prefix, role: row.role, expiresAt: row.expiresAt, key },
    { status: 201 },
  );
}
