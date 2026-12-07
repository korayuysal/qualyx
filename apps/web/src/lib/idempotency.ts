import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { and, eq, lt } from 'drizzle-orm';
import { schema } from '@qualyx/core';
import { db } from '@/lib/db';

/** A key is remembered this long; after that the same key starts a new run. */
export const IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;
const HEADER = 'idempotency-key';

export type IdempotencyKey = { key: string; requestHash: string };

/** The request's Idempotency-Key, a 400 response if it is malformed, or null if none was sent. */
export function readIdempotencyKey(request: Request, body: unknown): IdempotencyKey | NextResponse | null {
  if (!request.headers.has(HEADER)) return null;
  const key = request.headers.get(HEADER)?.trim() ?? '';
  if (!key || key.length > 200) {
    return NextResponse.json({ error: 'Idempotency-Key must be 1 to 200 characters' }, { status: 400 });
  }
  return { key, requestHash: crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex') };
}

/**
 * The run an earlier request with this key made, or a 422 response if the key was used for a different request.
 * Null when the key is new (expired ones are forgotten here).
 */
export async function previousRun(
  workspaceId: string,
  idem: IdempotencyKey,
): Promise<{ runId: string } | NextResponse | null> {
  await db
    .delete(schema.idempotencyKeys)
    .where(
      and(
        eq(schema.idempotencyKeys.workspaceId, workspaceId),
        eq(schema.idempotencyKeys.key, idem.key),
        lt(schema.idempotencyKeys.createdAt, new Date(Date.now() - IDEMPOTENCY_WINDOW_MS)),
      ),
    );
  const [row] = await db
    .select()
    .from(schema.idempotencyKeys)
    .where(and(eq(schema.idempotencyKeys.workspaceId, workspaceId), eq(schema.idempotencyKeys.key, idem.key)))
    .limit(1);
  if (!row) return null;
  if (row.requestHash !== idem.requestHash) {
    return NextResponse.json(
      { error: 'This Idempotency-Key was already used for a different request' },
      { status: 422 },
    );
  }
  return { runId: row.runId };
}
