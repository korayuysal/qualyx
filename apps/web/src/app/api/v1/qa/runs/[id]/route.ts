import fs from 'node:fs';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { getScreenshotsRoot, verifyApiOrSession } from '@/lib/api-auth';
import { schema } from '@qualyx/core';
import { isValidUuid } from '@/lib/http';

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const identity = await verifyApiOrSession(request);
  if (!identity.authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { id } = await context.params;
  if (!isValidUuid(id)) return NextResponse.json({ error: 'Run not found' }, { status: 404 });
  const [run] = await db
    .select()
    .from(schema.runs)
    .where(eq(schema.runs.id, id))
    .limit(1);

  if (!run) {
    return NextResponse.json({ error: 'Run not found' }, { status: 404 });
  }

  const results = await db
    .select()
    .from(schema.testResults)
    .where(eq(schema.testResults.runId, id));

  const shotDir = path.join(getScreenshotsRoot(), id);
  let screenshots: string[] = [];
  if (fs.existsSync(shotDir)) {
    screenshots = fs
      .readdirSync(shotDir)
      .filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f))
      .map((f) => `/api/v1/qa/runs/${id}/screenshots/${encodeURIComponent(f)}`);
  }

  const baseUrl = (process.env.APP_URL || process.env.AUTH_URL || '').replace(/\/$/, '');
  return NextResponse.json({
    run_id: run.id,
    scenario_id: run.scenarioId,
    status: run.status,
    total_tests: run.totalTests,
    passed: run.passed,
    failed: run.failed,
    skipped: run.skipped,
    duration_ms: run.duration,
    started_at: run.startedAt,
    completed_at: run.completedAt,
    report_url: `${baseUrl}/runs/${run.id}`,
    screenshots,
    findings: results.map((r) => ({
      id: r.id,
      rule_id: r.ruleId,
      rule_name: r.ruleName,
      app_name: r.appName,
      status: r.status,
      severity: r.severity,
      duration_ms: r.duration,
      error: r.error,
      screenshot: r.screenshot,
      steps: r.stepsJson,
      validations: r.validationsJson,
    })),
    result: run.resultJson,
  });
}
