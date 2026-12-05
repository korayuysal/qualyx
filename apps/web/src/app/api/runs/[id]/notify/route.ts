import { NextResponse } from 'next/server';
import { verifyApiOrSession } from '@/lib/api-auth';
import { db } from '@/lib/db';
import {
  schema,
  decryptSecret,
  dispatchStoredIntegration,
  type RunResult,
} from '@qualyx/core';
import { asc, eq } from 'drizzle-orm';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const identity = await verifyApiOrSession(request);
  if (!identity.authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { id } = await params;
  const body = await request.json();
  const integrationId = String(body?.integrationId || '');
  if (!integrationId) {
    return NextResponse.json({ error: 'integrationId is required' }, { status: 400 });
  }

  const [run] = await db
    .select()
    .from(schema.runs)
    .where(eq(schema.runs.id, id))
    .limit(1);
  if (!run) return NextResponse.json({ error: 'Run not found' }, { status: 404 });

  const [integration] = await db
    .select()
    .from(schema.integrations)
    .where(eq(schema.integrations.id, integrationId))
    .limit(1);
  if (!integration) return NextResponse.json({ error: 'Integration not found' }, { status: 404 });

  let scenarioName = 'QA Run';
  if (run.scenarioId) {
    const [sc] = await db
      .select({ name: schema.scenarios.name })
      .from(schema.scenarios)
      .where(eq(schema.scenarios.id, run.scenarioId))
      .limit(1);
    if (sc) scenarioName = sc.name;
  }

  const testRows = await db
    .select()
    .from(schema.testResults)
    .where(eq(schema.testResults.runId, id))
    .orderBy(asc(schema.testResults.completedAt));

  const runResult: RunResult = {
    runId: run.id,
    startedAt: run.startedAt.toISOString(),
    completedAt: (run.completedAt ?? new Date()).toISOString(),
    duration: run.duration ?? 0,
    totalTests: run.totalTests,
    passed: run.passed,
    failed: run.failed,
    skipped: run.skipped,
    environment: run.environment || 'default',
    results: testRows.map((r) => ({
      ruleId: r.ruleId,
      ruleName: r.ruleName,
      appName: r.appName,
      status: r.status,
      severity: r.severity,
      startedAt: r.startedAt.toISOString(),
      completedAt: r.completedAt.toISOString(),
      duration: r.duration,
      steps: Array.isArray(r.stepsJson) ? (r.stepsJson as RunResult['results'][number]['steps']) : [],
      validations: Array.isArray(r.validationsJson)
        ? (r.validationsJson as RunResult['results'][number]['validations'])
        : [],
      error: r.error ?? undefined,
      screenshot: r.screenshot ?? undefined,
      retryCount: r.retryCount,
    })),
  };

  let decryptedConfig: Record<string, unknown>;
  try {
    decryptedConfig = JSON.parse(decryptSecret(integration.configEncrypted)) as Record<string, unknown>;
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'Failed to decrypt integration' },
      { status: 500 },
    );
  }

  const appUrl = (process.env.APP_URL || process.env.AUTH_URL || 'https://qualyx.korayuysal.com').replace(/\/$/, '');
  const reportUrl = `${appUrl}/runs/${run.id}`;

  const outcome = await dispatchStoredIntegration(
    {
      id: integration.id,
      type: integration.type,
      name: integration.name,
      enabled: true,
      notifyOn: integration.notifyOn,
      config: decryptedConfig,
    },
    runResult,
    scenarioName,
    reportUrl,
    { forceSend: true },
  );

  const [delivery] = await db
    .insert(schema.notificationDeliveries)
    .values({
      runId: run.id,
      integrationId: integration.id,
      channelType: integration.type,
      channelName: integration.name,
      status: outcome.status,
      error: outcome.error ?? null,
    })
    .returning();

  return NextResponse.json(
    {
      ok: outcome.status === 'sent',
      delivery: {
        id: delivery.id,
        channelType: delivery.channelType,
        channelName: delivery.channelName,
        status: delivery.status,
        error: delivery.error,
        deliveredAt: delivery.deliveredAt.toISOString(),
      },
    },
    { status: outcome.status === 'sent' ? 200 : 502 },
  );
}
