import { NextResponse } from 'next/server';
import { requireWorkspace } from '@/lib/workspace';
import { db } from '@/lib/db';
import { auditActorForTriggers } from '@/lib/audit';
import { enqueueRun } from '@/lib/queue';
import { guardRunLimits, runLimitResponse } from '@/lib/limits';
import { isPlainObject, isValidUuid, parseJsonBody } from '@/lib/http';
import { RunLimitError, schema } from '@qualyx/core';
import { and, eq } from 'drizzle-orm';

export async function POST(request: Request) {
  const gate = await requireWorkspace(request, 'run');
  if (!gate.ok) return gate.response;
  const { access } = gate;

  const bodyRes = await parseJsonBody(request);
  if (!bodyRes.ok) return bodyRes.response;
  const scenarioId = isPlainObject(bodyRes.data) ? bodyRes.data.scenarioId : undefined;

  if (!isValidUuid(scenarioId)) {
    return NextResponse.json({ error: 'scenarioId must be a scenario id' }, { status: 400 });
  }

  // Verify scenario exists
  const [scenario] = await db
    .select()
    .from(schema.scenarios)
    .where(and(eq(schema.scenarios.id, scenarioId), eq(schema.scenarios.workspaceId, access.workspace.id)))
    .limit(1);

  if (!scenario) {
    return NextResponse.json({ error: 'Scenario not found' }, { status: 404 });
  }

  // Create a run record
  let run;
  try {
    run = await db.transaction(async (tx) => {
      await guardRunLimits(tx, access.workspace.id);
      await auditActorForTriggers(tx, access, request);
      const [row] = await tx
        .insert(schema.runs)
        .values({
          workspaceId: access.workspace.id,
          scenarioId,
          status: 'running',
          triggeredBy: 'manual',
          triggeredByUser: access.userId,
        })
        .returning();
      return row;
    });
  } catch (err) {
    if (err instanceof RunLimitError) return runLimitResponse(err);
    throw err;
  }

  // Enqueue a pg-boss job for the worker to pick up; enqueueRun marks the run failed if that fails.
  try {
    await enqueueRun({ runId: run.id, scenarioId });
  } catch {
    return NextResponse.json({ error: 'The run could not be queued', runId: run.id }, { status: 503 });
  }

  return NextResponse.json({ runId: run.id }, { status: 201 });
}
