import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Job } from 'pg-boss';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  Executor,
  checkBudgetLimits,
  parseConfigFromYaml,
  configFromFlow,
  getDb,
  schema,
  sendAllNotifications,
  decryptSecret,
  dispatchAllStoredIntegrations,
  safeOutboundFetch,
  RUN_MAX_DURATION_MS,
  NON_NOTIFICATION_INTEGRATION_TYPES,
  mentionsInbox,
  type MailosaurIntegrationConfig,
  type StoredIntegrationRecord,
  type RunResult,
} from '@qualyx/core';
import type { RunScenarioJob } from './queue.js';
import { failRunIfRunning, MSG_TOO_LONG, runWithDeadline } from './watchdog.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

/**
 * Verify decoded bytes match PNG, JPEG, or WebP file signatures (magic bytes).
 */
export function detectImageExtension(buf: Buffer): 'png' | 'jpg' | 'webp' | null {
  if (buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png';
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'jpg';
  }
  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

function isPathInsideDir(candidatePath: string, allowedDir: string): boolean {
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedAllowed = path.resolve(allowedDir);
  const rel = path.relative(resolvedAllowed, resolvedCandidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Persist a screenshot (either a file path strictly inside os.tmpdir()/runScreenshotDir
 * or a valid PNG/JPEG/WebP base64 payload) into runScreenshotDir.
 */
export function persistScreenshot(
  rawScreenshot: string | undefined,
  runScreenshotDir: string,
  ruleId: string,
  allowedDirs: string[] = [os.tmpdir(), runScreenshotDir],
): string | null {
  if (!rawScreenshot || !rawScreenshot.trim()) return null;
  const trimmed = rawScreenshot.trim();

  // Case 1: existing file strictly inside allowed temporary / screenshot directories
  if (trimmed.length < 512 && !trimmed.startsWith('data:image/') && fs.existsSync(trimmed)) {
    try {
      const realSource = fs.realpathSync(trimmed);
      const allowed = allowedDirs.some((dir) => {
        try {
          return isPathInsideDir(realSource, fs.realpathSync(dir));
        } catch {
          return isPathInsideDir(realSource, dir);
        }
      });
      if (!allowed) return null;

      const fileBuf = fs.readFileSync(realSource);
      const detectedExt = detectImageExtension(fileBuf);
      if (!detectedExt) return null;

      const destName = path.basename(realSource);
      const safeName = /\.(png|jpg|jpeg|webp)$/i.test(destName)
        ? destName
        : `${ruleId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'shot'}-${Date.now()}.${detectedExt}`;
      const destPath = path.join(runScreenshotDir, safeName);
      if (path.resolve(realSource) !== path.resolve(destPath)) {
        fs.copyFileSync(realSource, destPath);
      }
      return safeName;
    } catch {
      return null;
    }
  }

  // Case 2: base64 data URI or raw base64 image string verified by image magic bytes
  let b64 = trimmed;
  const dataUriMatch = trimmed.match(/^data:image\/(?:png|jpeg|jpg|webp);base64,(.+)$/i);
  if (dataUriMatch) {
    b64 = dataUriMatch[1];
  }

  if (b64.length >= 32 && /^[A-Za-z0-9+/=\s]+$/.test(b64.slice(0, 256))) {
    try {
      const buf = Buffer.from(b64.replace(/\s+/g, ''), 'base64');
      const detectedExt = detectImageExtension(buf);
      if (!detectedExt) return null;

      const safeRule = ruleId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'shot';
      const destName = `${safeRule}-${Date.now()}.${detectedExt}`;
      fs.writeFileSync(path.join(runScreenshotDir, destName), buf);
      return destName;
    } catch {
      return null;
    }
  }

  return null;
}

export async function handleRunScenario(jobs: Job<RunScenarioJob>[]): Promise<void> {
  for (const job of jobs) {
    const abort = new AbortController();
    await runWithDeadline(processJob(job, abort.signal), RUN_MAX_DURATION_MS, async () => {
      abort.abort();
      if (await failRunIfRunning(job.data.runId, MSG_TOO_LONG)) {
        await reportStoppedRun(job.data, MSG_TOO_LONG);
      }
    });
  }
}

function buildFailedRunResult(p: {
  runId: string;
  scenarioId: string;
  scenarioName: string;
  severity?: string | null;
  message: string;
  totalTests: number;
  passed: number;
  failed: number;
  skipped: number;
}): RunResult {
  const nowIso = new Date().toISOString();
  return {
    runId: p.runId,
    startedAt: nowIso,
    completedAt: nowIso,
    duration: 0,
    totalTests: Math.max(p.totalTests, 1),
    passed: p.passed,
    failed: Math.max(p.failed, 1),
    skipped: p.skipped,
    environment: 'default',
    results: [
      {
        ruleId: p.scenarioId,
        ruleName: p.scenarioName,
        appName: p.scenarioName,
        status: 'failed',
        severity: p.severity || 'high',
        startedAt: nowIso,
        completedAt: nowIso,
        duration: 0,
        steps: [],
        validations: [],
        error: p.message,
        retryCount: 0,
      },
    ],
  };
}

/**
 * Tell the scenario's channels and the API caller that a run was stopped (deadline or watchdog).
 * Without the job data (watchdog), there is no callback secret, so no callback is sent.
 */
export async function reportStoppedRun(job: RunScenarioJob, message: string): Promise<void> {
  try {
    const db = getDb();
    const [scenario] = await db
      .select({
        workspaceId: schema.scenarios.workspaceId,
        name: schema.scenarios.name,
        severity: schema.scenarios.severity,
        notifyOn: schema.scenarios.notifyOn,
        notificationChannelIds: schema.scenarios.notificationChannelIds,
      })
      .from(schema.scenarios)
      .where(eq(schema.scenarios.id, job.scenarioId))
      .limit(1);
    const [run] = await db
      .select({ totalTests: schema.runs.totalTests, passed: schema.runs.passed, failed: schema.runs.failed, skipped: schema.runs.skipped })
      .from(schema.runs)
      .where(eq(schema.runs.id, job.runId))
      .limit(1);
    if (!scenario || !run) return;

    const runResult = buildFailedRunResult({
      runId: job.runId,
      scenarioId: job.scenarioId,
      scenarioName: scenario.name,
      severity: scenario.severity,
      message,
      ...run,
    });
    const appUrl = process.env.APP_URL || process.env.AUTH_URL;
    const baseUrl = appUrl ? appUrl.replace(/\/$/, '') : '';
    const reportUrl = baseUrl ? `${baseUrl}/runs/${job.runId}` : undefined;
    const channelIds = Array.from(
      new Set([...(scenario.notificationChannelIds ?? []), ...(job.notificationChannelIds ?? [])]),
    ).filter(isValidUuid);

    await dispatchDbIntegrations({
      runId: job.runId,
      workspaceId: scenario.workspaceId,
      scenarioName: scenario.name,
      runResult,
      reportUrl,
      explicitChannelIds: channelIds,
      scenarioNotifyOn: scenario.notifyOn,
    });
    await dispatchCallbackWebhook({
      callbackUrl: job.callbackUrl,
      callbackSecret: job.callbackSecret,
      payload: {
        run_id: job.runId,
        scenario_id: job.scenarioId,
        external_ref: job.externalRef ?? null,
        status: 'failed',
        passed: run.passed,
        failed: run.failed,
        skipped: run.skipped,
        total_tests: run.totalTests,
        duration_ms: null,
        error: message,
        report_url: reportUrl ?? null,
        screenshots: [],
        findings: [],
      },
    });
  } catch (err) {
    console.warn(`[job:${job.runId}] Could not report stopped run:`, err instanceof Error ? err.message : err);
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
    const res = await safeOutboundFetch(params.callbackUrl, {
      method: 'POST',
      headers,
      body: rawBody,
    });
    console.log(`[webhook] POST callback -> HTTP ${res.status}`);
  } catch (err) {
    console.warn(`[webhook] Callback dispatch failed:`, err instanceof Error ? err.message : String(err));
  }
}

async function dispatchDbIntegrations(params: {
  runId: string;
  /** Channels of other workspaces are never used, even if their ids were passed. */
  workspaceId: string;
  scenarioName: string;
  runResult: RunResult;
  reportUrl?: string;
  explicitChannelIds: string[];
  scenarioNotifyOn?: 'failure' | 'always' | 'success';
}): Promise<void> {
  const db = getDb();
  const validExplicitIds = params.explicitChannelIds.filter(isValidUuid);

  // Explicit selection takes precedence; default channels are used only when scenario/schedule didn't bind specific channels
  const rows =
    validExplicitIds.length > 0
      ? await db
          .select()
          .from(schema.integrations)
          .where(
            and(
              eq(schema.integrations.workspaceId, params.workspaceId),
              eq(schema.integrations.enabled, true),
              inArray(schema.integrations.id, validExplicitIds),
            ),
          )
      : await db
          .select()
          .from(schema.integrations)
          .where(
            and(
              eq(schema.integrations.workspaceId, params.workspaceId),
              eq(schema.integrations.enabled, true),
              eq(schema.integrations.isDefault, true),
            ),
          );

  if (rows.length === 0) return;

  const records: StoredIntegrationRecord[] = [];
  for (const row of rows) {
    if (NON_NOTIFICATION_INTEGRATION_TYPES.has(row.type)) continue;
    try {
      let decrypted: string;
      try {
        decrypted = decryptSecret(row.configEncrypted, undefined, `${row.id}:${row.type}`);
      } catch {
        // Fallback for rows encrypted without AAD
        decrypted = decryptSecret(row.configEncrypted);
      }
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

  const explicitSet = new Set(validExplicitIds);
  const outcomes = await dispatchAllStoredIntegrations(
    records,
    params.runResult,
    params.scenarioName,
    params.reportUrl,
    validExplicitIds.length > 0
      ? { overridePolicy: params.scenarioNotifyOn, overridePolicyForIds: explicitSet }
      : undefined,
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

function collectRunScreenshots(runScreenshotDir: string, runId: string, baseUrl: string): string[] {
  if (!fs.existsSync(runScreenshotDir)) return [];
  return fs
    .readdirSync(runScreenshotDir)
    .filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f))
    .map((f) => `${baseUrl}/api/v1/qa/runs/${runId}/screenshots/${encodeURIComponent(f)}`);
}

function decryptIntegrationConfig(row: { id: string; type: string; configEncrypted: string }): Record<string, unknown> {
  let decrypted: string;
  try {
    decrypted = decryptSecret(row.configEncrypted, undefined, `${row.id}:${row.type}`);
  } catch {
    // Fallback for rows encrypted without AAD
    decrypted = decryptSecret(row.configEncrypted);
  }
  return JSON.parse(decrypted) as Record<string, unknown>;
}

/** The enabled Mailosaur test inbox (the default one if there are several), if any. */
export async function loadMailosaurIntegration(workspaceId: string): Promise<MailosaurIntegrationConfig | undefined> {
  // Several enabled inboxes: the default one, else the newest.
  const [row] = await getDb()
    .select()
    .from(schema.integrations)
    .where(
      and(
        eq(schema.integrations.workspaceId, workspaceId),
        eq(schema.integrations.type, 'mailosaur'),
        eq(schema.integrations.enabled, true),
      ),
    )
    .orderBy(desc(schema.integrations.isDefault), desc(schema.integrations.createdAt))
    .limit(1);
  if (!row) return undefined;
  try {
    const config = decryptIntegrationConfig(row);
    if (typeof config.api_key !== 'string' || typeof config.server_id !== 'string') return undefined;
    return { api_key: config.api_key, server_id: config.server_id };
  } catch (err) {
    console.warn(`[mailosaur] Could not read integration ${row.name}:`, err instanceof Error ? err.message : err);
    return undefined;
  }
}

/**
 * Save the run's cost so far. No status filter: a cancelled or timed-out run still spent the money. `greatest` keeps a
 * late, smaller total from a parallel test from overwriting a larger one.
 */
export async function saveRunCost(db: ReturnType<typeof getDb>, runId: string, total: number): Promise<void> {
  await db.execute(
    sql`update runs set cost_usd = greatest(coalesce(cost_usd, 0), ${total}) where id = ${runId}`,
  );
}

async function processJob(job: Job<RunScenarioJob>, signal?: AbortSignal): Promise<void> {
  const { runId, scenarioId, callbackUrl, callbackSecret, externalRef, notificationChannelIds } = job.data;
  const db = getDb();

  // The watchdog may have failed or the user cancelled the run while its job waited.
  const [startingRun] = await db
    .select({ status: schema.runs.status })
    .from(schema.runs)
    .where(eq(schema.runs.id, runId))
    .limit(1);
  if (startingRun && startingRun.status !== 'running') {
    console.log(`[job:${runId}] Skipped: run is already ${startingRun.status}`);
    return;
  }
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
      workspaceId: schema.scenarios.workspaceId,
      name: schema.scenarios.name,
      prompt: schema.scenarios.prompt,
      url: schema.scenarios.url,
      yamlContent: schema.scenarios.yamlContent,
      severity: schema.scenarios.severity,
      stepsJson: schema.scenarios.stepsJson,
      validationsJson: schema.scenarios.validationsJson,
      notificationChannelIds: schema.scenarios.notificationChannelIds,
      notifyOn: schema.scenarios.notifyOn,
      testDataEnabled: schema.scenarios.testDataEnabled,
      paymentTestMode: schema.scenarios.paymentTestMode,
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
      .where(and(eq(schema.runs.id, runId), eq(schema.runs.status, 'running')));
    return;
  }

  const effectiveChannelIds = Array.from(
    new Set([
      ...(Array.isArray(scenario.notificationChannelIds) ? scenario.notificationChannelIds : []),
      ...(Array.isArray(notificationChannelIds) ? notificationChannelIds : []),
    ]),
  ).filter(isValidUuid);

  // The inbox (and its API key) only goes to runs that need it: generated test data or a step about email/SMS.
  const scenarioText = [scenario.prompt, scenario.yamlContent, ...(scenario.stepsJson ?? []), ...(scenario.validationsJson ?? [])]
    .filter(Boolean)
    .join('\n');
  const yamlWantsTestData = /\bgenerate_test_data:\s*true\b/.test(scenario.yamlContent ?? '');
  const mailosaur =
    scenario.testDataEnabled || yamlWantsTestData || mentionsInbox(scenarioText)
      ? await loadMailosaurIntegration(scenario.workspaceId)
      : undefined;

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
        testDataEnabled: scenario.testDataEnabled,
        paymentTestMode: scenario.paymentTestMode,
        mailosaur,
      });
    } else if (scenario.yamlContent) {
      // No ${VAR} from the worker's environment: it holds the database URL and the auth secret.
      const result = parseConfigFromYaml(scenario.yamlContent, {});
      config = result.config;
      // A YAML scenario's own Mailosaur settings win over the stored integration.
      if (mailosaur && !config.integrations?.mailosaur) {
        config = { ...config, integrations: { ...config.integrations, mailosaur } };
      }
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
      .where(and(eq(schema.runs.id, runId), eq(schema.runs.status, 'running')));
    return;
  }

  const totalTests = config.apps.reduce((sum: number, app: { rules: unknown[] }) => sum + app.rules.length, 0);
  await db
    .update(schema.runs)
    .set({ totalTests })
    .where(and(eq(schema.runs.id, runId), eq(schema.runs.status, 'running')));

  let passedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;

  const executor = new Executor(config, {
    signal,
    screenshotDir: runScreenshotDir,
    blockPrivateNetwork: true,
    forceHeadless: true,
    onCostUpdate: (total) => saveRunCost(db, runId, total),
    // If this check throws, the run fails: better than spending without a limit.
    beforeTest: async () => {
      const refusal = await checkBudgetLimits(db, scenario.workspaceId);
      if (refusal) console.log(`[job:${runId}] Budget reached (${refusal.code}); skipping remaining tests`);
      return refusal;
    },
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
          testDataJson: result.testData ?? null,
        });

        if (result.status === 'passed') passedCount++;
        else if (result.status === 'failed') failedCount++;
        else skippedCount++;

        await db
          .update(schema.runs)
          .set({ passed: passedCount, failed: failedCount, skipped: skippedCount })
          .where(and(eq(schema.runs.id, runId), eq(schema.runs.status, 'running')));

        console.log(`[job:${runId}] Test complete: ${result.appName} / ${result.ruleName} → ${result.status}`);

        const [currentRun] = await db
          .select({ status: schema.runs.status })
          .from(schema.runs)
          .where(eq(schema.runs.id, runId))
          .limit(1);

        if (currentRun?.status !== 'running') {
          throw new Error(
            currentRun?.status === 'cancelled' ? 'Run cancelled by user' : 'Run stopped: it is no longer running',
          );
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

  // Phase 1: Execute tests (ONLY execution errors mark the run failed)
  let runResult: RunResult;
  try {
    runResult = await executor.run();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    const [currentRun] = await db
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(eq(schema.runs.id, runId))
      .limit(1);

    // Whatever the outcome, the money was spent: count it toward the budgets.
    if (executor.costUsd !== undefined) {
      await saveRunCost(db, runId, executor.costUsd).catch((e) =>
        console.warn(`[job:${runId}] Failed to save run cost:`, e),
      );
    }

    const isCancelled = currentRun?.status === 'cancelled';
    if (currentRun && currentRun.status !== 'running' && !isCancelled) {
      // Already failed by the deadline or the watchdog, which set the reason: keep it.
      console.log(`[job:${runId}] Stopped (${currentRun.status}): ${message}`);
      return;
    }
    if (!isCancelled) {
      const updated = await db
        .update(schema.runs)
        .set({
          status: 'failed',
          completedAt: new Date(),
          duration: 0,
          resultJson: { error: message },
        })
        .where(and(eq(schema.runs.id, runId), eq(schema.runs.status, 'running')))
        .returning({ id: schema.runs.id });
      if (updated.length === 0) {
        // The deadline or the watchdog stopped it meanwhile and already reported it.
        console.log(`[job:${runId}] Stopped elsewhere: ${message}`);
        return;
      }

      const crashedResult = buildFailedRunResult({
        runId,
        scenarioId,
        scenarioName: scenario.name,
        severity: scenario.severity,
        message,
        totalTests,
        passed: passedCount,
        failed: failedCount,
        skipped: skippedCount,
      });

      await dispatchDbIntegrations({
        runId,
        workspaceId: scenario.workspaceId,
        scenarioName: scenario.name,
        runResult: crashedResult,
        reportUrl,
        explicitChannelIds: effectiveChannelIds,
        scenarioNotifyOn: scenario.notifyOn,
      }).catch((e) => console.warn(`[job:${runId}] Failure notification error:`, e));
    }

    console.error(`[job:${runId}] Run failed:`, message);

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
        screenshots: collectRunScreenshots(runScreenshotDir, runId, baseUrl),
        findings: [],
      },
    });
    return;
  }

  // Phase 2: Persist final run outcome with retry before post-run notifications
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const updated = await db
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
          costUsd: runResult.costUsd ?? null,
        })
        .where(and(eq(schema.runs.id, runId), eq(schema.runs.status, 'running')))
        .returning({ id: schema.runs.id });
      if (updated.length === 0) {
        // The money was spent all the same: count it toward the budgets.
        if (runResult.costUsd !== undefined) {
          await saveRunCost(db, runId, runResult.costUsd);
        }
        console.log(`[job:${runId}] Finished after the run was stopped; result not saved.`);
        return;
      }
      break;
    } catch (persistErr) {
      console.warn(`[job:${runId}] Failed to persist final status (attempt ${attempt}/3):`, persistErr);
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, attempt * 1000));
      }
    }
  }

  console.log(`[job:${runId}] Run complete: ${runResult.passed}/${runResult.totalTests} passed`);

  // Phase 3: Post-run notifications & callbacks (isolated — never flip completed run status)
  try {
    const outcomes = await sendAllNotifications(runResult, config, reportUrl);
    for (const o of outcomes) {
      const skipped = o.ok && 'skipped' in o && o.skipped === true;
      await db.insert(schema.notificationDeliveries).values({
        runId,
        integrationId: null,
        channelType: o.channel,
        channelName: `YAML (${o.channel})`,
        status: o.ok ? (skipped ? 'skipped' : 'sent') : 'failed',
        error: o.ok ? null : o.error,
      });
      if (!o.ok) {
        console.warn(`[job:${runId}] YAML notification ${o.channel} failed: ${o.error}`);
      }
    }
  } catch (err) {
    console.warn(`[job:${runId}] YAML notification dispatch error:`, err);
  }

  try {
    await dispatchDbIntegrations({
      runId,
      workspaceId: scenario.workspaceId,
      scenarioName: scenario.name,
      runResult,
      reportUrl,
      explicitChannelIds: effectiveChannelIds,
      scenarioNotifyOn: scenario.notifyOn,
    });
  } catch (err) {
    console.warn(`[job:${runId}] DB integration dispatch error:`, err);
  }

  try {
    const screenshots = collectRunScreenshots(runScreenshotDir, runId, baseUrl);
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
  } catch (err) {
    console.warn(`[job:${runId}] Post-run callback error:`, err);
  }
}
