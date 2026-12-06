import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { db } from '@/lib/db';
import { enqueueRun } from '@/lib/queue';
import { isPlainObject, isValidUuid, parseJsonBody } from '@/lib/http';
import { schema } from '@qualyx/core';
import { eq } from 'drizzle-orm';

export async function POST(request: Request) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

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
    .where(eq(schema.scenarios.id, scenarioId))
    .limit(1);

  if (!scenario) {
    return NextResponse.json({ error: 'Scenario not found' }, { status: 404 });
  }

  // Create a run record
  const [run] = await db
    .insert(schema.runs)
    .values({
      scenarioId,
      status: 'running',
      triggeredBy: 'manual',
      triggeredByUser: session.user?.id,
    })
    .returning();

  // Enqueue a pg-boss job for the worker to pick up; enqueueRun marks the run failed if that fails.
  try {
    await enqueueRun({ runId: run.id, scenarioId });
  } catch {
    return NextResponse.json({ error: 'The run could not be queued', runId: run.id }, { status: 503 });
  }

  return NextResponse.json({ runId: run.id }, { status: 201 });
}
