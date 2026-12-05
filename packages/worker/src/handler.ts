import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type PgBoss from 'pg-boss';
import { eq, inArray, or } from 'drizzle-orm';
import {
  Executor,
  parseConfigFromYaml,
  configFromFlow,
  getDb,
  schema,
  sendAllNotifications,
  decryptSecret,
  dispatchAllStoredIntegrations,
  type StoredIntegrationRecord,
  type RunResult,
} from '@qualyx/core';
import type { RunScenarioJob } from './queue.js';

export async function handleRunScenario(jobs: PgBoss.Job<RunScenarioJob>[]): Promise<void> {
  for (const job of jobs) {
    await processJob(job);
  }
}

/**
 * Persist a screenshot (either a file path on disk or a base64 string) into runScreenshotDir.
 * Returns the stored basename (safe for URL delivery) or null if nothing could be saved.
 */
function persistScreenshot(
  rawScreenshot: string | undefined,
  runScreenshotDir: string,
  ruleId: string,
): string | null {
  if (!rawScreenshot || !rawScreenshot.trim()) return null;
  const trimmed = rawScreenshot.trim();

  // Case 1: existing file on disk
  if (trimmed.length < 512 && !trimmed.startsWith('data:image/') && fs.existsSync(trimmed)) {
    try {
      const destName = path.basename(trimmed);
      const destPath = path.join(runScreenshotDir, destName);
      if (path.resolve(trimmed) !== path.resolve(destPath)) {
        fs.copyFileSync(trimmed, destPath);
      }
      return destName;
    } catch {
      return null;
    }
  }

  // Case 2: base64 data URI or raw base64 image string
  let ext = 'png';
  let b64 = trimmed;
  const dataUriMatch = trimmed.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i);
  if (dataUriMatch) {
    ext = dataUriMatch[1].toLowerCase() === 'jpeg' ? 'jpg' : dataUriMatch[1].toLowerCase();
    b64 = dataUriMatch[2];
  }

  // Validate plausible base64 image payload
  if (b64.length >= 64 && /^[A-Za-z0-9+/=\s]+$/.test(b64.slice(0, 256))) {
    try {
      const buf = Buffer.from(b64.replace(/\s+/g, ''), 'base64');
      if (buf.length >= 32) {
        const safeRule = ruleId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'shot';
        const destName = `${safeRule}-${Date.now()}.${ext}`;
        fs.writeFileSync(path.join(runScreenshotDir, destName), buf);
        return destName;
      }
    } catch {
      return null;
    }
  }

  return null;
}

async function dispatchCallbackWebhook(params: {
  callbackUrl?: string;
  callbackSecret?: string;
  payload: Record<string, unknown>;
}): Promise<void> {
  if (!params.callbackUrl) return;
  const rawBody = JSON.stringify(params.payload);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'Qualyx-Worker/1.0',
  };
  if (params.callbackSecret) {
    const sig = crypto
      .createHmac('sha256', params.callbackSecret)
      .update(rawBody)
      .digest('hex');
    headers['X-Qualyx-Signature'] = `sha256=${sig}`;
  }
  try {
    const res = await fetch(params.callbackUrl, {
      method: 'POST',
      headers,
      body: rawBody,
      signal: AbortSignal.timeout(10000),
    });
    console.log(`[webhook] POST ${params.callbackUrl} -> HTTP ${res.status}`);
  } catch (err) {
    console.warn(`[webhook] Callback to ${params.callbackUrl} failed:`, err);
  }
}

async function dispatchDbIntegrations(params: {
  runId: string;
  scenarioName: string;
  runResult: RunResult;
  reportUrl?: string;
  channelIds: string[];
  scenarioNotifyOn?: 'failure' | 'always' | 'success';
}): Promise<void> {
  const db = getDb();

  // Load explicitly bound integrations + all enabled default integrations
  const whereClause =
    params.channelIds.length > 0
      ? or(
          inArray(schema.integrations.id, params.channelIds),
          eq(schema.integrations.isDefault, true),
        )
      : eq(schema.integrations.isDefault, true);

  const rows = await db.select().from(schema.integrations).where(whereClause);
  if (rows.length === 0) return;

  const records: StoredIntegrationRecord[] = [];
  for (const row of rows) {
    if (!row.enabled) continue;
    try {
      const decrypted = decryptSecret(row.configEncrypted);
      const parsed = JSON.parse(decrypted) as Record<string, unknown>;
      records.push({
        id: row.id,
        type: row.type,
        name: row.name,
        enabled: row.enabled,
        notifyOn: row.notifyOn,
        config: parsed,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to decrypt integration config';
      console.warn(`[job:${params.runId}] Integration ${row.name} decrypt error: ${msg}`);
      await db.insert(schema.notificationDeliveries).values({
        runId: params.runId,
        integrationId: row.id,
        channelType: row.type,
        channelName: row.name,
        status: 'failed',
        error: msg,
      });
    }
  }

  if (records.length === 0) return;

  const outcomes = await dispatchAllStoredIntegrations(
    records,
    params.runResult,
    params.scenarioName,
    params.reportUrl,
    params.channelIds.length > 0 ? { overridePolicy: params.scenarioNotifyOn } : undefined,
  );

  for (const o of outcomes) {
    await db.insert(schema.notificationDeliveries).values({
      runId: params.runId,
      integrationId: o.integrationId,
      channelType: o.channelType,
      channelName: o.channelName,
      status: o.status,
      error: o.error ?? null,
    });
    if (o.status === 'sent') {
      console.log(`[job:${params.runId}] integration ${o.channelType} (${o.channelName}): sent`);
    } else if (o.status === 'failed') {
      console.warn(`[job:${params.runId}] integration ${o.channelType} (${o.channelName}) failed: ${o.error}`);
    }
  }
}

async function processJob(job: PgBoss.Job<RunScenarioJob>): Promise<void> {
  const { runId, scenarioId, callbackUrl, callbackSecret, externalRef, notificationChannelIds } = job.data;
  const db = getDb();
  const screenshotsRoot = process.env.QUALYX_SCREENSHOTS_DIR || '/var/lib/qualyx/screenshots';
  const runScreenshotDir = path.join(screenshotsRoot, runId);
  try {
    fs.mkdirSync(runScreenshotDir, { recursive: true });
  } catch {
    // non-fatal if directory is read-only
  }

  console.log(`[job:${runId}] Starting run for scenario ${scenarioId}`);

  const [scenario] = await db
    .select({
      name: schema.scenarios.name,
      prompt: schema.scenarios.prompt,
      url: schema.scenarios.url,
      yamlContent: schema.scenarios.yamlContent,
      severity: schema.scenarios.severity,
      stepsJson: schema.scenarios.stepsJson,
      validationsJson: schema.scenarios.validationsJson,
      notificationChannelIds: schema.scenarios.notificationChannelIds,
      notifyOn: schema.scenarios.notifyOn,
    })
    .from(schema.scenarios)
    .where(eq(schema.scenarios.id, scenarioId))
    .limit(1);

  if (!scenario) {
    console.error(`[job:${runId}] Scenario ${scenarioId} not found`);
    await db
      .update(schema.runs)
      .set({
        status: 'failed',
        completedAt: new Date(),
        resultJson: { error: `Scenario ${scenarioId} not found` },
      })
      .where(eq(schema.runs.id, runId));
    return;
  }

  const effectiveChannelIds = Array.from(
    new Set([
      ...(Array.isArray(scenario.notificationChannelIds) ? scenario.notificationChannelIds : []),
      ...(Array.isArray(notificationChannelIds) ? notificationChannelIds : []),
    ]),
  );

  let config;
  try {
    if (scenario.prompt && scenario.url) {
      config = configFromFlow({
        scenarioId,
        name: scenario.name,
        url: scenario.url,
        prompt: scenario.prompt,
        severity: scenario.severity,
        steps: scenario.stepsJson,
        validations: scenario.validationsJson,
      });
    } else if (scenario.yamlContent) {
      const result = parseConfigFromYaml(scenario.yamlContent);
      config = result.config;
      if (result.warnings.length > 0) {
        console.warn(`[job:${runId}] Config warnings:`, result.warnings);
      }
    } else {
      throw new Error('Scenario has neither prompt+url nor yamlContent');
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to parse config';
    console.error(`[job:${runId}] Config parse error:`, message);
    await db
      .update(schema.runs)
      .set({
        status: 'failed',
        completedAt: new Date(),
        resultJson: { error: message },
      })
      .where(eq(schema.runs.id, runId));
    return;
  }

  const totalTests = config.apps.reduce((sum: number, app: { rules: unknown[] }) => sum + app.rules.length, 0);
  await db
    .update(schema.runs)
    .set({ totalTests })
    .where(eq(schema.runs.id, runId));

  let passedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;

  const executor = new Executor(config, {
    callbacks: {
      onTestStart(app, rule) {
        console.log(`[job:${runId}] Test starting: ${app.name} / ${rule.name}`);
      },

      async onTestComplete(result) {
        const savedScreenshot = persistScreenshot(result.screenshot, runScreenshotDir, result.ruleId);

        await db.insert(schema.testResults).values({
          runId,
          ruleId: result.ruleId,
          ruleName: result.ruleName,
          appName: result.appName,
          status: result.status === 'pending' ? 'skipped' : result.status,
          severity: result.severity,
          startedAt: new Date(result.startedAt),
          completedAt: new Date(result.completedAt),
          duration: result.duration,
          error: result.error ?? null,
          screenshot: savedScreenshot,
          retryCount: result.retryCount,
          stepsJson: result.steps,
          validationsJson: result.validations,
        });

        if (result.status === 'passed') passedCount++;
        else if (result.status === 'failed') failedCount++;
        else skippedCount++;

        await db
          .update(schema.runs)
          .set({ passed: passedCount, failed: failedCount, skipped: skippedCount })
          .where(eq(schema.runs.id, runId));

        console.log(`[job:${runId}] Test complete: ${result.appName} / ${result.ruleName} → ${result.status}`);

        const [currentRun] = await db
          .select({ status: schema.runs.status })
          .from(schema.runs)
          .where(eq(schema.runs.id, runId))
          .limit(1);

        if (currentRun?.status === 'cancelled') {
          throw new Error('Run cancelled by user');
        }
      },

      onTestRetry(app, rule, attempt, maxRetries) {
        console.log(`[job:${runId}] Retrying: ${app.name} / ${rule.name} (attempt ${attempt}/${maxRetries})`);
      },
    },
  });

  const appUrl = process.env.APP_URL || process.env.AUTH_URL;
  const baseUrl = appUrl ? appUrl.replace(/\/$/, '') : '';
  const reportUrl = baseUrl ? `${baseUrl}/runs/${runId}` : undefined;

  try {
    const runResult = await executor.run();

    await db
      .update(schema.runs)
      .set({
        status: runResult.failed > 0 ? 'failed' : 'completed',
        completedAt: new Date(),
        duration: runResult.duration,
        totalTests: runResult.totalTests,
        passed: runResult.passed,
        failed: runResult.failed,
        skipped: runResult.skipped,
        resultJson: runResult,
      })
      .where(eq(schema.runs.id, runId));

    console.log(`[job:${runId}] Run complete: ${runResult.passed}/${runResult.totalTests} passed`);

    // 1) YAML-configured notifications (if any)
    const outcomes = await sendAllNotifications(runResult, config, reportUrl);
    for (const o of outcomes) {
      await db.insert(schema.notificationDeliveries).values({
        runId,
        integrationId: null,
        channelType: o.channel,
        channelName: `YAML (${o.channel})`,
        status: o.ok ? 'sent' : 'failed',
        error: o.ok ? null : o.error,
      });
      if (o.ok) {
        console.log(`[job:${runId}] notification ${o.channel}: ok`);
      } else {
        console.warn(`[job:${runId}] notification ${o.channel} failed: ${o.error}`);
      }
    }

    // 2) Stored DB Integrations (Slack, Teams, Telegram, Email, SMS, Webhook)
    await dispatchDbIntegrations({
      runId,
      scenarioName: scenario.name,
      runResult,
      reportUrl,
      channelIds: effectiveChannelIds,
      scenarioNotifyOn: scenario.notifyOn,
    });

    // 3) Collect saved screenshots & dispatch signed callback webhook
    let screenshots: string[] = [];
    if (fs.existsSync(runScreenshotDir)) {
      screenshots = fs
        .readdirSync(runScreenshotDir)
        .filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f))
        .map((f) => `${baseUrl}/api/v1/qa/runs/${runId}/screenshots/${encodeURIComponent(f)}`);
    }
    const findings = await db
      .select()
      .from(schema.testResults)
      .where(eq(schema.testResults.runId, runId));

    await dispatchCallbackWebhook({
      callbackUrl,
      callbackSecret,
      payload: {
        run_id: runId,
        scenario_id: scenarioId,
        external_ref: externalRef ?? null,
        status: runResult.failed > 0 ? 'failed' : 'completed',
        passed: runResult.passed,
        failed: runResult.failed,
        skipped: runResult.skipped,
        total_tests: runResult.totalTests,
        duration_ms: runResult.duration,
        report_url: reportUrl ?? null,
        screenshots,
        findings: findings.map((r) => ({
          rule_name: r.ruleName,
          status: r.status,
          severity: r.severity,
          error: r.error,
          steps: r.stepsJson,
          validations: r.validationsJson,
        })),
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';

    const [currentRun] = await db
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(eq(schema.runs.id, runId))
      .limit(1);

    const isCancelled = currentRun?.status === 'cancelled';
    if (!isCancelled) {
      await db
        .update(schema.runs)
        .set({
          status: 'failed',
          completedAt: new Date(),
          duration: 0,
          resultJson: { error: message },
        })
        .where(eq(schema.runs.id, runId));

      // Notify configured DB channels about the execution crash too
      const nowIso = new Date().toISOString();
      const crashedResult: RunResult = {
        runId,
        startedAt: nowIso,
        completedAt: nowIso,
        duration: 0,
        totalTests: Math.max(totalTests, 1),
        passed: passedCount,
        failed: Math.max(failedCount, 1),
        skipped: skippedCount,
        environment: 'default',
        results: [
          {
            ruleId: scenarioId,
            ruleName: scenario.name,
            appName: scenario.name,
            status: 'failed',
            severity: scenario.severity || 'high',
            startedAt: nowIso,
            completedAt: nowIso,
            duration: 0,
            steps: [],
            validations: [],
            error: message,
            retryCount: 0,
          },
        ],
      };
      await dispatchDbIntegrations({
        runId,
        scenarioName: scenario.name,
        runResult: crashedResult,
        reportUrl,
        channelIds: effectiveChannelIds,
        scenarioNotifyOn: scenario.notifyOn,
      }).catch((e) => console.warn(`[job:${runId}] Failure notification error:`, e));
    }

    console.error(`[job:${runId}] Run failed:`, message);

    let screenshots: string[] = [];
    if (fs.existsSync(runScreenshotDir)) {
      screenshots = fs
        .readdirSync(runScreenshotDir)
        .filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f))
        .map((f) => `${baseUrl}/api/v1/qa/runs/${runId}/screenshots/${encodeURIComponent(f)}`);
    }
    await dispatchCallbackWebhook({
      callbackUrl,
      callbackSecret,
      payload: {
        run_id: runId,
        scenario_id: scenarioId,
        external_ref: externalRef ?? null,
        status: isCancelled ? 'cancelled' : 'failed',
        passed: passedCount,
        failed: failedCount,
        skipped: skippedCount,
        total_tests: totalTests,
        duration_ms: 0,
        error: message,
        report_url: reportUrl ?? null,
        screenshots,
        findings: [],
      },
    });
  }
}
