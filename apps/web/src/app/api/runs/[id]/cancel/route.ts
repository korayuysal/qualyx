import { NextResponse } from 'next/server';
import { requireWorkspaceOf, runWorkspaceId } from '@/lib/workspace';
import { db } from '@/lib/db';
import { auditActorForTriggers } from '@/lib/audit';
import { getBoss, JOB_RUN_SCENARIO } from '@/lib/queue';
import { isValidUuid } from '@/lib/http';
import { schema } from '@qualyx/core';
import { and, eq } from 'drizzle-orm';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: runId } = await params;
  const gate = await requireWorkspaceOf(request, 'run', () => runWorkspaceId(runId), 'Run not found');
  if (!gate.ok) return gate.response;
  const { access } = gate;
  if (!isValidUuid(runId)) return NextResponse.json({ error: 'Run not found' }, { status: 404 });

  // Fetch the run
  const [run] = await db
    .select({ status: schema.runs.status })
    .from(schema.runs)
    .where(and(eq(schema.runs.id, runId), eq(schema.runs.workspaceId, access.workspace.id)))
    .limit(1);

  if (!run) {
    return NextResponse.json({ error: 'Run not found' }, { status: 404 });
  }

  if (run.status !== 'running') {
    return NextResponse.json({ error: 'Run is not running' }, { status: 400 });
  }

  // Mark as cancelled in DB; the run trigger logs it as done by the caller.
  const cancelled = await db.transaction(async (tx) => {
    await auditActorForTriggers(tx, access, request);
    return tx
      .update(schema.runs)
      .set({
        status: 'cancelled',
        completedAt: new Date(),
      })
      .where(and(eq(schema.runs.id, runId), eq(schema.runs.status, 'running')))
      .returning({ id: schema.runs.id });
  });
  if (cancelled.length === 0) {
    return NextResponse.json({ error: 'Run is not running' }, { status: 400 });
  }

  // Cancel the pg-boss job (run ID matches job ID)
  try {
    const boss = await getBoss();
    await boss.cancel(JOB_RUN_SCENARIO, runId);
  } catch {
    // Job may already be completed or not exist — that's fine
  }

  return NextResponse.json({ status: 'cancelled' });
}
