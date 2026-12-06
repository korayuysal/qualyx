import { NextResponse } from 'next/server';
import { requireWorkspace } from '@/lib/workspace';
import { db } from '@/lib/db';
import { getBoss, JOB_RUN_SCENARIO } from '@/lib/queue';
import { isValidUuid } from '@/lib/http';
import { schema } from '@qualyx/core';
import { and, eq } from 'drizzle-orm';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const gate = await requireWorkspace(request, 'run');
  if (!gate.ok) return gate.response;
  const { access } = gate;

  const { id: runId } = await params;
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

  // Mark as cancelled in DB
  await db
    .update(schema.runs)
    .set({
      status: 'cancelled',
      completedAt: new Date(),
    })
    .where(eq(schema.runs.id, runId));

  // Cancel the pg-boss job (run ID matches job ID)
  try {
    const boss = await getBoss();
    await boss.cancel(JOB_RUN_SCENARIO, runId);
  } catch {
    // Job may already be completed or not exist — that's fine
  }

  return NextResponse.json({ status: 'cancelled' });
}
