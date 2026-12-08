import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { and, eq, lt } from 'drizzle-orm';
import { schema } from '@qualyx/core';
import { db } from '@/lib/db';

/** A key is remembered this long; after that the same key starts a new run. */
export const IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000;
const HEADER = 'idempotency-key';

export type IdempotencyKey = { key: string; requestHash: string };

/** JSON with object keys sorted, so the same body in another key order hashes the same. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * The request's Idempotency-Key, a 400 response if it is malformed, or null if none was sent. The caller (API key or
 * user) is part of the hash, so two callers that happen to pick the same key never get each other's run.
 */
export function readIdempotencyKey(
  request: Request,
  body: unknown,
  caller: string | null,
): IdempotencyKey | NextResponse | null {
  if (!request.headers.has(HEADER)) return null;
  const key = request.headers.get(HEADER)?.trim() ?? '';
  if (!key || key.length > 200) {
    return NextResponse.json({ error: 'Idempotency-Key must be 1 to 200 characters' }, { status: 400 });
  }
  const requestHash = crypto
    .createHash('sha256')
    .update(`${caller ?? 'server'}\n${canonicalJson(body)}`)
    .digest('hex');
  return { key, requestHash };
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
