import { NextResponse } from 'next/server';
import { RunLimitError, checkRunLimits } from '@qualyx/core';
import type { db as appDb } from '@/lib/db';

type Tx = Pick<typeof appDb, 'select' | 'execute'>;

/** Call inside a run's transaction, before inserting the run: throws RunLimitError, rolling it all back. */
export async function guardRunLimits(tx: Tx, workspaceId: string): Promise<void> {
  const refusal = await checkRunLimits(tx, workspaceId);
  if (refusal) throw new RunLimitError(refusal);
}

export function runLimitResponse(err: RunLimitError): NextResponse {
  return NextResponse.json(
    { error: err.refusal.message, limit: err.refusal.code, retry_after_seconds: err.refusal.retryAfterSeconds },
    { status: 429, headers: { 'Retry-After': String(err.refusal.retryAfterSeconds) } },
  );
}
