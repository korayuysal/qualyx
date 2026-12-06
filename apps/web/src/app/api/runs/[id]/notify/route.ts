import { NextResponse } from 'next/server';
import { requireWorkspaceOf, runWorkspaceId } from '@/lib/workspace';
import { getAppBaseUrl, isValidUuid, parseJsonBody } from '@/lib/http';
import { db } from '@/lib/db';
import { audit } from '@/lib/audit';
import {
  schema,
  decryptSecret,
  dispatchStoredIntegration,
  type RunResult,
} from '@qualyx/core';
import { and, asc, eq } from 'drizzle-orm';

function extractExecutionError(resultJson: unknown): string | undefined {
  if (resultJson && typeof resultJson === 'object' && 'error' in resultJson) {
    const err = (resultJson as { error?: unknown }).error;
    if (typeof err === 'string' && err.trim()) return err;
  }
  return undefined;
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const gate = await requireWorkspaceOf(request, 'run', () => runWorkspaceId(id), 'Run not found');
  if (!gate.ok) return gate.response;
  const { access } = gate;
  if (!isValidUuid(id)) {
    return NextResponse.json({ error: 'Run not found' }, { status: 404 });
  }

  const bodyRes = await parseJsonBody<{ integrationId?: string; force?: boolean }>(request);
  if (!bodyRes.ok) return bodyRes.response;

  const integrationId = String(bodyRes.data.integrationId || '');
  if (!isValidUuid(integrationId)) {
    return NextResponse.json({ error: 'Valid integrationId UUID is required' }, { status: 400 });
  }

  const [run] = await db
    .select()
    .from(schema.runs)
    .where(and(eq(schema.runs.id, id), eq(schema.runs.workspaceId, access.workspace.id)))
    .limit(1);
  if (!run) return NextResponse.json({ error: 'Run not found' }, { status: 404 });

  const [integration] = await db
    .select()
    .from(schema.integrations)
    .where(and(eq(schema.integrations.id, integrationId), eq(schema.integrations.workspaceId, access.workspace.id)))
    .limit(1);
  if (!integration) return NextResponse.json({ error: 'Integration not found' }, { status: 404 });

  if (!integration.enabled && bodyRes.data.force !== true) {
    return NextResponse.json(
      { error: 'Integration is currently disabled. Enable it or pass force: true.' },
      { status: 409 },
    );
  }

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

  const execError = extractExecutionError(run.resultJson);
  const terminalFailed = run.status === 'failed' || run.failed > 0;
  const resultsList: RunResult['results'] = testRows.map((r) => ({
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
  }));

  if (terminalFailed && resultsList.length === 0) {
    resultsList.push({
      ruleId: run.scenarioId ?? run.id,
      ruleName: scenarioName,
      appName: scenarioName,
      status: 'failed',
      severity: 'high',
      startedAt: run.startedAt.toISOString(),
      completedAt: (run.completedAt ?? new Date()).toISOString(),
      duration: run.duration ?? 0,
      steps: [],
      validations: [],
      error: execError ?? 'Execution failed before test results were recorded',
      retryCount: 0,
    });
  }

  const runResult: RunResult = {
    runId: run.id,
    startedAt: run.startedAt.toISOString(),
    completedAt: (run.completedAt ?? new Date()).toISOString(),
    duration: run.duration ?? 0,
    totalTests: Math.max(run.totalTests, resultsList.length),
    passed: run.passed,
    failed: terminalFailed ? Math.max(run.failed, 1) : run.failed,
    skipped: run.skipped,
    environment: run.environment || 'default',
    results: resultsList,
  };

  let decryptedConfig: Record<string, unknown>;
  try {
    let raw: string;
    try {
      raw = decryptSecret(integration.configEncrypted, undefined, `${integration.id}:${integration.type}`);
    } catch {
      raw = decryptSecret(integration.configEncrypted);
    }
    decryptedConfig = JSON.parse(raw) as Record<string, unknown>;
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'Failed to decrypt integration' },
      { status: 500 },
    );
  }

  const appUrl = getAppBaseUrl();
  const reportUrl = appUrl ? `${appUrl}/runs/${run.id}` : undefined;

  const outcome = await dispatchStoredIntegration(
    {
      id: integration.id,
      type: integration.type,
      name: integration.name,
      enabled: integration.enabled,
      notifyOn: integration.notifyOn,
      config: decryptedConfig,
    },
    runResult,
    scenarioName,
    reportUrl,
    { forceSend: true, ignoreEnabled: bodyRes.data.force === true },
  );

  const delivery = await db.transaction(async (tx) => {
    const [row] = await tx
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
    await audit(tx, access, request, {
      action: 'run.notify',
      targetType: 'run',
      targetId: run.id,
      metadata: { integrationId: integration.id, channelName: integration.name, status: outcome.status },
    });
    return row;
  });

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
