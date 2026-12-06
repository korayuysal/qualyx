import fs from 'node:fs';
import path from 'node:path';
import { db } from '@/lib/db';
import { schema } from '@qualyx/core';
import { and, asc, desc, eq } from 'drizzle-orm';
import { notFound } from 'next/navigation';
import { getScreenshotsRoot } from '@/lib/api-auth';
import { RunDetail } from './run-detail';
import { pageWorkspaceOf, runWorkspaceId } from '@/lib/workspace';

export const dynamic = 'force-dynamic';

export default async function RunDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  // Links from notifications point here: open the run in its own workspace if the user is in it.
  const runWorkspace = await runWorkspaceId(id);
  const access = runWorkspace ? await pageWorkspaceOf(runWorkspace) : null;
  if (!access) notFound();
  const ws = access.workspace.id;

  const [run] = await db
    .select()
    .from(schema.runs)
    .where(and(eq(schema.runs.id, id), eq(schema.runs.workspaceId, ws)))
    .limit(1);

  if (!run) notFound();

  let scenarioName = 'Unknown Scenario';
  let scenarioUrl: string | null = null;
  if (run.scenarioId) {
    const [scenario] = await db
      .select({ name: schema.scenarios.name, url: schema.scenarios.url })
      .from(schema.scenarios)
      .where(eq(schema.scenarios.id, run.scenarioId))
      .limit(1);
    if (scenario) {
      scenarioName = scenario.name;
      scenarioUrl = scenario.url;
    }
  }

  const testResults = await db
    .select()
    .from(schema.testResults)
    .where(eq(schema.testResults.runId, id))
    .orderBy(asc(schema.testResults.completedAt));

  const deliveries = await db
    .select()
    .from(schema.notificationDeliveries)
    .where(eq(schema.notificationDeliveries.runId, id))
    .orderBy(desc(schema.notificationDeliveries.deliveredAt));

  const integrations = await db
    .select({
      id: schema.integrations.id,
      type: schema.integrations.type,
      name: schema.integrations.name,
      enabled: schema.integrations.enabled,
    })
    .from(schema.integrations)
    .where(and(eq(schema.integrations.workspaceId, ws), eq(schema.integrations.enabled, true)));

  const shotDir = path.join(getScreenshotsRoot(), id);
  const screenshots = fs.existsSync(shotDir)
    ? fs
        .readdirSync(shotDir)
        .filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f))
        .map((f) => ({
          filename: f,
          url: `/api/v1/qa/runs/${id}/screenshots/${encodeURIComponent(f)}`,
        }))
    : [];

  const executionError =
    run.resultJson && typeof run.resultJson === 'object' && 'error' in run.resultJson
      ? String((run.resultJson as { error?: unknown }).error || '') || null
      : null;

  return (
    <div className="space-y-6">
      <RunDetail
        run={{
          id: run.id,
          scenarioId: run.scenarioId,
          status: run.status,
          executionError,
          totalTests: run.totalTests,
          passed: run.passed,
          failed: run.failed,
          skipped: run.skipped,
          duration: run.duration,
          triggeredBy: run.triggeredBy,
          startedAt: run.startedAt.toISOString(),
          completedAt: run.completedAt?.toISOString() ?? null,
        }}
        scenarioName={scenarioName}
        scenarioUrl={scenarioUrl}
        initialTestResults={testResults.map((tr) => ({
          id: tr.id,
          ruleId: tr.ruleId,
          ruleName: tr.ruleName,
          appName: tr.appName,
          status: tr.status,
          severity: tr.severity,
          duration: tr.duration,
          error: tr.error,
          screenshot: tr.screenshot,
          retryCount: tr.retryCount,
          stepsJson: tr.stepsJson,
          validationsJson: tr.validationsJson,
          completedAt: tr.completedAt.toISOString(),
        }))}
        screenshots={screenshots}
        initialDeliveries={deliveries.map((d) => ({
          id: d.id,
          channelType: d.channelType,
          channelName: d.channelName,
          status: d.status,
          error: d.error,
          deliveredAt: d.deliveredAt.toISOString(),
        }))}
        integrations={integrations}
      />
    </div>
  );
}
