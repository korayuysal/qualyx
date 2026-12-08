import { NextResponse } from 'next/server';
import { z } from 'zod';
import { db } from '@/lib/db';
import { audit, auditActorForTriggers } from '@/lib/audit';
import { enqueueRun } from '@/lib/queue';
import { guardRunLimits, runLimitResponse } from '@/lib/limits';
import { previousRun, readIdempotencyKey } from '@/lib/idempotency';
import { foreignChannelIds, isUniqueViolation, requireWorkspace } from '@/lib/workspace';
import { getAppBaseUrl, parseJsonBody } from '@/lib/http';
import { HttpUrlSchema, HttpsUrlSchema, RunLimitError, compileQaBriefToFlow, deriveScenarioName, schema } from '@qualyx/core';
import { desc, eq } from 'drizzle-orm';

const CreateQaRunSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  url: HttpUrlSchema,
  task_description: z.string().trim().min(2).max(8000),
  acceptance_criteria: z.array(z.string().trim().min(1)).optional(),
  callback_url: HttpsUrlSchema.optional(),
  callback_secret: z.string().max(256).optional(),
  external_ref: z.string().max(200).optional(),
  environment: z.string().max(64).optional(),
  notification_channel_ids: z.array(z.string().uuid()).max(20).optional(),
});

export async function GET(request: Request) {
  const gate = await requireWorkspace(request, 'read');
  if (!gate.ok) return gate.response;
  const { access } = gate;

  const rows = await db
    .select()
    .from(schema.runs)
    .where(eq(schema.runs.workspaceId, access.workspace.id))
    .orderBy(desc(schema.runs.startedAt))
    .limit(25);

  return NextResponse.json({
    runs: rows.map((r) => ({
      run_id: r.id,
      scenario_id: r.scenarioId,
      status: r.status,
      total_tests: r.totalTests,
      passed: r.passed,
      failed: r.failed,
      skipped: r.skipped,
      duration_ms: r.duration,
      triggered_by: r.triggeredBy,
      started_at: r.startedAt,
      completed_at: r.completedAt,
    })),
  });
}

export async function POST(request: Request) {
  const gate = await requireWorkspace(request, 'edit');
  if (!gate.ok) return gate.response;
  const { access } = gate;

  const bodyRes = await parseJsonBody(request);
  if (!bodyRes.ok) return bodyRes.response;

  let parsed;
  try {
    parsed = CreateQaRunSchema.parse(bodyRes.data);
  } catch (err) {
    return NextResponse.json(
      { error: 'Invalid QA run request', detail: err instanceof Error ? err.message : String(err) },
      { status: 400 },
    );
  }

  // A retried request (CI, a flaky network) with the same key gets the first run back, not a second paid run.
  const idem = readIdempotencyKey(request, bodyRes.data, access.apiKeyId ?? access.userId);
  if (idem instanceof NextResponse) return idem;
  if (idem) {
    const earlier = await previousRun(access.workspace.id, idem);
    if (earlier instanceof NextResponse) return earlier;
    if (earlier) return replay(earlier.runId);
  }

  const channelIds = parsed.notification_channel_ids ?? [];
  if ((await foreignChannelIds(access.workspace.id, channelIds)).length > 0) {
    return NextResponse.json({ error: 'notification_channel_ids must be channels of this workspace' }, { status: 400 });
  }

  const compiled = compileQaBriefToFlow({
    brief: parsed.task_description,
    url: parsed.url,
    name: parsed.name,
  });
  const scenarioName = parsed.name || deriveScenarioName(parsed.task_description, parsed.url);
  const validations =
    parsed.acceptance_criteria && parsed.acceptance_criteria.length > 0
      ? parsed.acceptance_criteria
      : compiled.validations;
  const criteriaBlock =
    validations.length > 0
      ? `\n\nAcceptance Criteria to verify:\n${validations.map((c, i) => `${i + 1}. ${c}`).join('\n')}`
      : '';
  const fullPrompt =
    `${parsed.task_description}${criteriaBlock}\n\n` +
    `After verifying the application UI at ${parsed.url}, check for console errors, broken layouts, ` +
    `and capture a full-page screenshot PNG.`;

  let created;
  try {
    created = await db.transaction(async (tx) => {
      await guardRunLimits(tx, access.workspace.id);
      await auditActorForTriggers(tx, access, request);
      const [scenario] = await tx
      .insert(schema.scenarios)
      .values({
        workspaceId: access.workspace.id,
        name: scenarioName,
        description: parsed.external_ref ? `Agentic QA run (${parsed.external_ref})` : compiled.summary,
        url: parsed.url,
        prompt: fullPrompt,
        severity: compiled.severity,
        stepsJson: compiled.steps,
        validationsJson: validations,
        notificationChannelIds: parsed.notification_channel_ids ?? [],
        notifyOn: compiled.notifyOn,
        createdBy: access.userId ?? null,
        updatedBy: access.userId ?? null,
      })
      .returning();
      await audit(tx, access, request, {
        action: 'scenario.create',
        targetType: 'scenario',
        targetId: scenario.id,
        metadata: { name: scenario.name, via: 'qa_run', externalRef: parsed.external_ref ?? null },
      });

      const [run] = await tx
      .insert(schema.runs)
      .values({
        workspaceId: access.workspace.id,
        scenarioId: scenario.id,
        status: 'running',
        environment: parsed.environment || 'preview',
        triggeredBy: 'api',
        triggeredByUser: access.userId ?? null,
        resultJson: {
          _meta: {
            external_ref: parsed.external_ref || null,
            callback_url: parsed.callback_url || null,
            preview_url: parsed.url,
          },
        },
      })
      .returning();
      if (idem) {
        await tx
          .insert(schema.idempotencyKeys)
          .values({ workspaceId: access.workspace.id, key: idem.key, requestHash: idem.requestHash, runId: run.id });
      }
      return { scenario, run };
    });
  } catch (err) {
    // The same key sent twice at once: the other request made the run (and may have taken the last slot).
    if (idem && (err instanceof RunLimitError || isUniqueViolation(err))) {
      const earlier = await previousRun(access.workspace.id, idem);
      if (earlier instanceof NextResponse) return earlier;
      if (earlier) return replay(earlier.runId);
    }
    if (err instanceof RunLimitError) return runLimitResponse(err);
    throw err;
  }
  const { scenario, run } = created;

  try {
    await enqueueRun({
      runId: run.id,
      scenarioId: scenario.id,
      callbackUrl: parsed.callback_url,
      callbackSecret: parsed.callback_secret,
      externalRef: parsed.external_ref,
      notificationChannelIds: parsed.notification_channel_ids,
    });
  } catch {
    // enqueueRun has already marked the run failed.
    return NextResponse.json({ error: 'The run could not be queued', run_id: run.id }, { status: 503 });
  }

  const baseUrl = getAppBaseUrl();
  return NextResponse.json(
    {
      run_id: run.id,
      scenario_id: scenario.id,
      status: 'running',
      status_url: `${baseUrl}/api/v1/qa/runs/${run.id}`,
      report_url: `${baseUrl}/runs/${run.id}`,
    },
    { status: 201 },
  );
}

/** The answer to a repeated request: the run the first request made, as it is now. */
async function replay(runId: string) {
  const [run] = await db
    .select({ id: schema.runs.id, scenarioId: schema.runs.scenarioId, status: schema.runs.status })
    .from(schema.runs)
    .where(eq(schema.runs.id, runId))
    .limit(1);
  const baseUrl = getAppBaseUrl();
  return NextResponse.json(
    {
      run_id: run.id,
      scenario_id: run.scenarioId,
      status: run.status,
      status_url: `${baseUrl}/api/v1/qa/runs/${run.id}`,
      report_url: `${baseUrl}/runs/${run.id}`,
    },
    { status: 200, headers: { 'Idempotent-Replayed': 'true' } },
  );
}
