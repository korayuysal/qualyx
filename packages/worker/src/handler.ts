import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type PgBoss from 'pg-boss';
import { eq } from 'drizzle-orm';
import {
  Executor,
  parseConfigFromYaml,
  configFromPrompt,
  getDb,
  schema,
  sendAllNotifications,
} from '@qualyx/core';
import type { RunScenarioJob } from './queue.js';

export async function handleRunScenario(jobs: PgBoss.Job<RunScenarioJob>[]): Promise<void> {
  for (const job of jobs) {
    await processJob(job);
  }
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

async function processJob(job: PgBoss.Job<RunScenarioJob>): Promise<void> {
  const { runId, scenarioId, callbackUrl, callbackSecret, externalRef } = job.data;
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

  let config;
  try {
    if (scenario.prompt && scenario.url) {
      config = configFromPrompt({
        name: scenario.name,
        url: scenario.url,
        prompt: scenario.prompt,
        scenarioId,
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

  // Count total tests and update the run record
  const totalTests = config.apps.reduce((sum: number, app: { rules: unknown[] }) => sum + app.rules.length, 0);
  await db
    .update(schema.runs)
    .set({ totalTests })
    .where(eq(schema.runs.id, runId));

  // Track running tallies for incremental updates
  let passedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;

  // Create and run the Executor with DB-updating callbacks
  const executor = new Executor(config, {
    callbacks: {
      onTestStart(app, rule) {
        console.log(`[job:${runId}] Test starting: ${app.name} / ${rule.name}`);
      },

      async onTestComplete(result) {
        // Persist any screenshot captured by Executor into the shared runScreenshotDir
        let savedScreenshot: string | null = result.screenshot ?? null;
        if (result.screenshot && fs.existsSync(result.screenshot)) {
          try {
            const destName = path.basename(result.screenshot);
            const destPath = path.join(runScreenshotDir, destName);
            if (path.resolve(result.screenshot) !== path.resolve(destPath)) {
              fs.copyFileSync(result.screenshot, destPath);
            }
            savedScreenshot = destName;
          } catch (copyErr) {
            console.warn(`[job:${runId}] Failed to copy screenshot:`, copyErr);
          }
        }

        // Insert individual test result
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

        // Update running tallies
        if (result.status === 'passed') passedCount++;
        else if (result.status === 'failed') failedCount++;
        else skippedCount++;

        await db
          .update(schema.runs)
          .set({ passed: passedCount, failed: failedCount, skipped: skippedCount })
          .where(eq(schema.runs.id, runId));

        console.log(`[job:${runId}] Test complete: ${result.appName} / ${result.ruleName} → ${result.status}`);

        // Check for cancellation between tests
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

  try {
    const runResult = await executor.run();

    // Final update with complete results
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

    const appUrl = process.env.APP_URL || process.env.AUTH_URL;
    const baseUrl = appUrl ? appUrl.replace(/\/$/, '') : '';
    const reportUrl = baseUrl ? `${baseUrl}/runs/${runId}` : undefined;
    const outcomes = await sendAllNotifications(runResult, config, reportUrl);
    for (const o of outcomes) {
      if (o.ok) {
        console.log(`[job:${runId}] notification ${o.channel}: ok`);
      } else {
        console.warn(`[job:${runId}] notification ${o.channel} failed: ${o.error}`);
      }
    }

    // Collect any screenshots written for this run & dispatch signed callback webhook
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

    // Don't overwrite 'cancelled' status
    const [currentRun] = await db
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(eq(schema.runs.id, runId))
      .limit(1);

    if (currentRun?.status !== 'cancelled') {
      await db
        .update(schema.runs)
        .set({
          status: 'failed',
          completedAt: new Date(),
          duration: 0,
          resultJson: { error: message },
        })
        .where(eq(schema.runs.id, runId));
    }

    console.error(`[job:${runId}] Run failed:`, message);

    const appUrl = process.env.APP_URL || process.env.AUTH_URL;
    const baseUrl = appUrl ? appUrl.replace(/\/$/, '') : '';
    const reportUrl = baseUrl ? `${baseUrl}/runs/${runId}` : null;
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
        status: currentRun?.status === 'cancelled' ? 'cancelled' : 'failed',
        passed: passedCount,
        failed: failedCount,
        skipped: skippedCount,
        total_tests: totalTests,
        duration_ms: 0,
        error: message,
        report_url: reportUrl,
        screenshots,
        findings: [],
      },
    });
  }
}
