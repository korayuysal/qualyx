import fs from 'node:fs';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { getScreenshotsRoot } from '@/lib/api-auth';
import { foreignChannelIds, requireWorkspace } from '@/lib/workspace';
import { getAppBaseUrl, isValidUuid, parseJsonBody } from '@/lib/http';
import { db } from '@/lib/db';
import { audit, auditActorForTriggers } from '@/lib/audit';
import { enqueueRun, getBoss } from '@/lib/queue';
import { guardRunLimits } from '@/lib/limits';
import { computeNextRunAt, validateCron } from '@/lib/cron';
import {
  HttpUrlSchema,
  HttpsUrlSchema,
  RunLimitError,
  compileQaBriefToFlow,
  decryptSecret,
  deriveScenarioName,
  dispatchStoredIntegration,
  enqueueRunJob,
  parseNaturalSchedule,
  roleAllows,
  schema,
  type WorkspacePermission,
  type RunResult,
} from '@qualyx/core';
import { and, asc, desc, eq, ne } from 'drizzle-orm';

const MCP_TOOLS = [
  {
    name: 'qualyx.create_qa_flow',
    description:
      'Compile a plain-English QA description into a structured Scenario, optional recurring Schedule, and matched Notification Channels (Slack, Teams, Telegram, Email, SMS), optionally running it immediately.',
    inputSchema: {
      type: 'object',
      required: ['brief'],
      properties: {
        brief: {
          type: 'string',
          description:
            'Plain-English description including URL, steps, validations, optional schedule (e.g. "weekdays at 9am"), and channels (e.g. "alert Slack and Telegram on failure")',
        },
        url: { type: 'string', description: 'Optional explicit target http(s) URL if not inside brief' },
        name: { type: 'string', description: 'Optional scenario name' },
        run_now: { type: 'boolean', description: 'Whether to start an immediate Playwright run (default false)' },
        test_data: {
          type: 'boolean',
          description: 'Fill forms with generated fake customer/traveler data (default: on for checkout, booking and sign-up briefs)',
        },
        payment_test_mode: {
          type: 'boolean',
          description: "Only if the site's payments run in test/sandbox mode: allow paying with test cards (default false)",
        },
        callback_url: { type: 'string', description: 'Optional https webhook URL to receive completion report' },
        external_ref: { type: 'string', description: 'External task ID or code (e.g. WOS-101)' },
      },
    },
  },
  {
    name: 'qualyx.run_qa_test',
    description:
      'Run a one-shot AI-powered Playwright QA verification against a web URL using a plain-English task description and acceptance criteria.',
    inputSchema: {
      type: 'object',
      required: ['url', 'task_description'],
      properties: {
        name: { type: 'string', description: 'Short scenario title' },
        url: { type: 'string', description: 'Target preview or staging http(s) URL to test' },
        task_description: { type: 'string', description: 'Plain-English description of what to test' },
        acceptance_criteria: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of assertions to validate',
        },
        callback_url: { type: 'string', description: 'Optional webhook URL to receive completion report' },
        external_ref: { type: 'string', description: 'External task ID or code (e.g. WOS-101)' },
      },
    },
  },
  {
    name: 'qualyx.schedule_qa_flow',
    description:
      'Attach a recurring schedule to an existing Qualyx scenario using natural language (e.g. "every 15 minutes", "weekdays at 9am") or a 5-field cron expression.',
    inputSchema: {
      type: 'object',
      required: ['scenario_id', 'schedule'],
      properties: {
        scenario_id: { type: 'string', description: 'Qualyx scenario UUID' },
        schedule: { type: 'string', description: 'Natural language schedule or 5-field cron expression' },
        notification_channel_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of Qualyx integration UUIDs to notify',
        },
      },
    },
  },
  {
    name: 'qualyx.get_qa_report',
    description:
      'Fetch live status, pass/fail findings, screenshot URLs, HTML report URL, and notification delivery statuses for a Qualyx QA run.',
    inputSchema: {
      type: 'object',
      required: ['run_id'],
      properties: {
        run_id: { type: 'string', description: 'Qualyx run UUID' },
      },
    },
  },
  {
    name: 'qualyx.list_recent_runs',
    description: 'List the 10 most recent Qualyx QA runs and their pass/fail status.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'qualyx.list_integrations',
    description:
      'List all configured notification channels (Slack, Microsoft Teams, Telegram, Email, SMS, Webhook) and their IDs so agents can route QA reports.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'qualyx.send_run_report',
    description: 'Send a completed QA run report directly to a specific configured notification channel.',
    inputSchema: {
      type: 'object',
      required: ['run_id', 'integration_id'],
      properties: {
        run_id: { type: 'string', description: 'Qualyx run UUID' },
        integration_id: { type: 'string', description: 'Qualyx integration UUID from qualyx.list_integrations' },
      },
    },
  },
];

function extractExecutionError(resultJson: unknown): string | undefined {
  if (resultJson && typeof resultJson === 'object' && 'error' in resultJson) {
    const err = (resultJson as { error?: unknown }).error;
    if (typeof err === 'string' && err.trim()) return err;
  }
  return undefined;
}

// Tools not listed only read.
const TOOL_PERMISSIONS: Record<string, WorkspacePermission> = {
  'qualyx.create_qa_flow': 'edit',
  'qualyx.run_qa_test': 'edit',
  'qualyx.schedule_qa_flow': 'edit',
  'qualyx.send_run_report': 'run',
};

/** A run refused by a workspace limit becomes a JSON-RPC error the agent can read, with when to retry. */
export async function POST(request: Request) {
  const copy = request.clone(); // the handler reads the body; the error reply needs its id
  try {
    return await handle(request);
  } catch (err) {
    if (!(err instanceof RunLimitError)) throw err;
    let id: unknown = null;
    try {
      id = ((await copy.json()) as { id?: unknown }).id ?? null;
    } catch {
      // the body was already rejected as invalid JSON before any run could be made
    }
    return NextResponse.json(
      {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32029,
          message: err.refusal.message,
          data: { limit: err.refusal.code, retry_after_seconds: err.refusal.retryAfterSeconds },
        },
      },
      // 200: MCP clients treat other statuses as a transport failure and would not show the agent this error.
      { status: 200, headers: { 'Retry-After': String(err.refusal.retryAfterSeconds) } },
    );
  }
}

async function handle(request: Request) {
  const gate = await requireWorkspace(request, 'read');
  if (!gate.ok) {
    const status = gate.response.status;
    const message =
      status === 401
        ? 'Unauthorized: send a workspace API key as Bearer token'
        : ((await gate.response.json()) as { error: string }).error;
    return NextResponse.json(
      { jsonrpc: '2.0', id: null, error: { code: status === 401 ? -32001 : -32003, message } },
      { status },
    );
  }
  const { access } = gate;

  const bodyRes = await parseJsonBody<{
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
  }>(request);
  if (!bodyRes.ok) {
    return NextResponse.json(
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON payload' } },
      { status: 400 },
    );
  }

  const body = bodyRes.data;
  const id = body?.id ?? 1;
  const method = String(body?.method || '');
  const params = (body?.params || {}) as Record<string, unknown>;
  const appUrl = getAppBaseUrl();

  if (method === 'initialize') {
    return NextResponse.json({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-03-26',
        serverInfo: { name: 'qualyx-qa-mcp', version: '2.0.0' },
        capabilities: { tools: {} },
      },
    });
  }

  if (method === 'tools/list') {
    return NextResponse.json({ jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } });
  }

  if (method === 'tools/call') {
    const toolName = String(params.name || '');
    const args = (params.arguments || {}) as Record<string, unknown>;
    if (!roleAllows(access.role, TOOL_PERMISSIONS[toolName] ?? 'read')) {
      return NextResponse.json({
        jsonrpc: '2.0',
        id,
        error: { code: -32003, message: `Your role in this workspace (${access.role}) cannot use ${toolName}` },
      });
    }

    if (toolName === 'qualyx.create_qa_flow') {
      const brief = String(args.brief || '').trim();
      if (!brief) {
        return NextResponse.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'brief is required' },
        });
      }
      const explicitUrl = typeof args.url === 'string' && args.url.trim() ? args.url.trim() : undefined;
      if (explicitUrl && !HttpUrlSchema.safeParse(explicitUrl).success) {
        return NextResponse.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'url must be a valid http:// or https:// URL' },
        });
      }
      const callbackUrl =
        typeof args.callback_url === 'string' && args.callback_url.trim() ? args.callback_url.trim() : undefined;
      if (callbackUrl && !HttpsUrlSchema.safeParse(callbackUrl).success) {
        return NextResponse.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'callback_url must be a valid https:// URL' },
        });
      }

      const compiled = compileQaBriefToFlow({
        brief,
        url: explicitUrl,
        name: typeof args.name === 'string' ? args.name : undefined,
      });
      if (!compiled.url || !HttpUrlSchema.safeParse(compiled.url).success) {
        return NextResponse.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'No valid http(s) URL found in brief; pass url argument' },
        });
      }

      const enabledIntegrations = await db
        .select()
        .from(schema.integrations)
        .where(
          and(
            eq(schema.integrations.workspaceId, access.workspace.id),
            eq(schema.integrations.enabled, true),
            ne(schema.integrations.type, 'mailosaur'),
          ),
        );
      const matchedIds = new Set<string>();
      for (const chType of compiled.notificationChannels) {
        for (const row of enabledIntegrations) {
          if (row.type === chType) matchedIds.add(row.id);
        }
      }
      if (matchedIds.size === 0) {
        for (const row of enabledIntegrations) {
          if (row.isDefault) matchedIds.add(row.id);
        }
      }
      const channelIds = Array.from(matchedIds);

      const validSchedule =
        compiled.schedule && validateCron(compiled.schedule.cronExpression).valid
          ? compiled.schedule
          : null;

      const { scenario, scheduleId, runId } = await db.transaction(async (tx) => {
        if (args.run_now === true) await guardRunLimits(tx, access.workspace.id);
        await auditActorForTriggers(tx, access, request);
        const [sc] = await tx
          .insert(schema.scenarios)
          .values({
            workspaceId: access.workspace.id,
            name: compiled.name,
            description: compiled.summary,
            prompt: compiled.prompt,
            url: compiled.url!,
            severity: compiled.severity,
            stepsJson: compiled.steps,
            validationsJson: compiled.validations,
            notificationChannelIds: channelIds,
            notifyOn: compiled.notifyOn,
            testDataEnabled: typeof args.test_data === 'boolean' ? args.test_data : compiled.testDataEnabled,
            paymentTestMode: args.payment_test_mode === true,
            createdBy: access.userId ?? null,
            updatedBy: access.userId ?? null,
          })
          .returning();
        await audit(tx, access, request, {
          action: 'scenario.create',
          targetType: 'scenario',
          targetId: sc.id,
          metadata: { name: sc.name, via: 'mcp' },
        });

        let schedId: string | null = null;
        if (validSchedule) {
          const [sched] = await tx
            .insert(schema.schedules)
            .values({
              workspaceId: access.workspace.id,
              scenarioId: sc.id,
              cronExpression: validSchedule.cronExpression,
              humanSchedule: validSchedule.humanLabel,
              notificationChannelIds: channelIds,
              enabled: true,
              nextRunAt: computeNextRunAt(validSchedule.cronExpression),
              createdBy: access.userId ?? null,
            })
            .returning();
          schedId = sched.id;
          await audit(tx, access, request, {
            action: 'schedule.create',
            targetType: 'schedule',
            targetId: sched.id,
            metadata: { scenarioId: sc.id, cronExpression: sched.cronExpression, enabled: true, via: 'mcp' },
          });
        }

        let createdRunId: string | null = null;
        if (args.run_now === true) {
          const [run] = await tx
            .insert(schema.runs)
            .values({
              workspaceId: access.workspace.id,
              scenarioId: sc.id,
              status: 'running',
              triggeredBy: 'api',
              triggeredByUser: access.userId ?? null,
            })
            .returning();
          createdRunId = run.id;
        }

        return { scenario: sc, scheduleId: schedId, runId: createdRunId };
      });

      if (runId) {
        try {
          await enqueueRunJob(
            await getBoss(),
            {
              runId,
              scenarioId: scenario.id,
              callbackUrl,
              externalRef: typeof args.external_ref === 'string' ? args.external_ref : undefined,
              notificationChannelIds: channelIds,
            },
          );
        } catch (err) {
          await db
            .update(schema.runs)
            .set({
              status: 'failed',
              completedAt: new Date(),
              resultJson: { error: err instanceof Error ? err.message : 'Queue dispatch failed' },
            })
            .where(eq(schema.runs.id, runId));
          return NextResponse.json({
            jsonrpc: '2.0',
            id,
            error: { code: -32000, message: 'Scenario saved, but failed to enqueue run' },
          });
        }
      }

      return NextResponse.json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                scenario_id: scenario.id,
                schedule_id: scheduleId,
                run_id: runId,
                report_url: runId ? (appUrl ? `${appUrl}/runs/${runId}` : `/runs/${runId}`) : null,
                compiled_flow: compiled,
                matched_channel_ids: channelIds,
              }),
            },
          ],
        },
      });
    }

    if (toolName === 'qualyx.run_qa_test') {
      const url = String(args.url || '').trim();
      const taskDescription = String(args.task_description || '').trim();
      if (!url || !taskDescription || !HttpUrlSchema.safeParse(url).success) {
        return NextResponse.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Valid http(s) url and task_description are required' },
        });
      }
      const callbackUrl =
        typeof args.callback_url === 'string' && args.callback_url.trim() ? args.callback_url.trim() : undefined;
      if (callbackUrl && !HttpsUrlSchema.safeParse(callbackUrl).success) {
        return NextResponse.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'callback_url must be a valid https:// URL' },
        });
      }

      const criteria = Array.isArray(args.acceptance_criteria)
        ? args.acceptance_criteria.map(String)
        : [];
      const compiled = compileQaBriefToFlow({
        brief: taskDescription,
        url,
        name: typeof args.name === 'string' ? args.name : undefined,
      });
      const name = String(args.name || '') || deriveScenarioName(taskDescription, url);
      const validations = criteria.length > 0 ? criteria : compiled.validations;
      const prompt =
        criteria.length > 0
          ? `${taskDescription}\n\nAcceptance Criteria:\n${criteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}`
          : compiled.prompt;

      const { scenario, run } = await db.transaction(async (tx) => {
        await guardRunLimits(tx, access.workspace.id);
        await auditActorForTriggers(tx, access, request);
        const [sc] = await tx
          .insert(schema.scenarios)
          .values({
            workspaceId: access.workspace.id,
            name,
            url,
            prompt,
            severity: compiled.severity,
            stepsJson: compiled.steps,
            validationsJson: validations,
            description: 'Triggered via Qualyx MCP',
            createdBy: access.userId ?? null,
            updatedBy: access.userId ?? null,
          })
          .returning();
        await audit(tx, access, request, {
          action: 'scenario.create',
          targetType: 'scenario',
          targetId: sc.id,
          metadata: { name: sc.name, via: 'mcp' },
        });

        const [r] = await tx
          .insert(schema.runs)
          .values({
            workspaceId: access.workspace.id,
            scenarioId: sc.id,
            status: 'running',
            triggeredBy: 'api',
            triggeredByUser: access.userId ?? null,
          })
          .returning();

        return { scenario: sc, run: r };
      });

      await enqueueRun({
        runId: run.id,
        scenarioId: scenario.id,
        callbackUrl,
        externalRef: typeof args.external_ref === 'string' ? args.external_ref : undefined,
      });

      return NextResponse.json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                run_id: run.id,
                scenario_id: scenario.id,
                status: 'running',
                report_url: appUrl ? `${appUrl}/runs/${run.id}` : `/runs/${run.id}`,
              }),
            },
          ],
        },
      });
    }

    if (toolName === 'qualyx.schedule_qa_flow') {
      const scenarioId = String(args.scenario_id || '');
      const scheduleText = String(args.schedule || '').trim();
      if (!isValidUuid(scenarioId)) {
        return NextResponse.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Valid scenario_id UUID is required' },
        });
      }

      const [existingScenario] = await db
        .select({ id: schema.scenarios.id })
        .from(schema.scenarios)
        .where(and(eq(schema.scenarios.id, scenarioId), eq(schema.scenarios.workspaceId, access.workspace.id)))
        .limit(1);
      if (!existingScenario) {
        return NextResponse.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32004, message: 'Scenario not found' },
        });
      }

      const parsed = parseNaturalSchedule(scheduleText);
      const cron = parsed?.cronExpression ?? scheduleText;
      const cronCheck = validateCron(cron);
      if (!cronCheck.valid) {
        return NextResponse.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Invalid schedule: ${cronCheck.error}` },
        });
      }

      const rawChannels = Array.isArray(args.notification_channel_ids)
        ? args.notification_channel_ids
        : [];
      const channelIds = rawChannels.filter(isValidUuid).slice(0, 20);
      if (rawChannels.length !== channelIds.length) {
        return NextResponse.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'All notification_channel_ids must be valid UUIDs' },
        });
      }
      if ((await foreignChannelIds(access.workspace.id, channelIds)).length > 0) {
        return NextResponse.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'notification_channel_ids must be channels of this workspace' },
        });
      }

      const created = await db.transaction(async (tx) => {
        const [row] = await tx
          .insert(schema.schedules)
          .values({
            workspaceId: access.workspace.id,
            scenarioId,
            cronExpression: cron,
            humanSchedule: parsed?.humanLabel ?? cron,
            notificationChannelIds: channelIds,
            enabled: true,
            nextRunAt: computeNextRunAt(cron),
            createdBy: access.userId ?? null,
          })
          .returning();
        await audit(tx, access, request, {
          action: 'schedule.create',
          targetType: 'schedule',
          targetId: row.id,
          metadata: { scenarioId, cronExpression: cron, enabled: true, via: 'mcp' },
        });
        return row;
      });

      return NextResponse.json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                schedule_id: created.id,
                cron_expression: created.cronExpression,
                human_schedule: created.humanSchedule,
                next_run_at: created.nextRunAt?.toISOString() ?? null,
              }),
            },
          ],
        },
      });
    }

    if (toolName === 'qualyx.get_qa_report') {
      const runId = String(args.run_id || '');
      if (!isValidUuid(runId)) {
        return NextResponse.json({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Valid run_id UUID required' } });
      }
      const [run] = await db
        .select()
        .from(schema.runs)
        .where(and(eq(schema.runs.id, runId), eq(schema.runs.workspaceId, access.workspace.id)))
        .limit(1);
      if (!run) {
        return NextResponse.json({ jsonrpc: '2.0', id, error: { code: -32004, message: 'Run not found' } });
      }
      const results = await db
        .select()
        .from(schema.testResults)
        .where(eq(schema.testResults.runId, runId))
        .orderBy(asc(schema.testResults.completedAt));
      const deliveries = await db
        .select()
        .from(schema.notificationDeliveries)
        .where(eq(schema.notificationDeliveries.runId, runId));

      const shotDir = path.join(getScreenshotsRoot(), runId);
      const screenshots = fs.existsSync(shotDir)
        ? fs
            .readdirSync(shotDir)
            .filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f))
            .map((f) => `${appUrl}/api/v1/qa/runs/${runId}/screenshots/${encodeURIComponent(f)}`)
        : [];

      return NextResponse.json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                run_id: run.id,
                status: run.status,
                execution_error: extractExecutionError(run.resultJson) ?? null,
                passed: run.passed,
                failed: run.failed,
                total_tests: run.totalTests,
                duration_ms: run.duration,
                report_url: appUrl ? `${appUrl}/runs/${run.id}` : `/runs/${run.id}`,
                html_report_url: appUrl
                  ? `${appUrl}/api/runs/${run.id}/report?format=html`
                  : `/api/runs/${run.id}/report?format=html`,
                screenshots,
                findings: results.map((r) => ({
                  rule_name: r.ruleName,
                  status: r.status,
                  severity: r.severity,
                  error: r.error,
                  steps: r.stepsJson,
                  validations: r.validationsJson,
                })),
                notifications: deliveries.map((d) => ({
                  channel_type: d.channelType,
                  channel_name: d.channelName,
                  status: d.status,
                  error: d.error,
                })),
              }),
            },
          ],
        },
      });
    }

    if (toolName === 'qualyx.list_recent_runs') {
      const rows = await db
        .select({
          id: schema.runs.id,
          status: schema.runs.status,
          passed: schema.runs.passed,
          failed: schema.runs.failed,
          totalTests: schema.runs.totalTests,
          startedAt: schema.runs.startedAt,
          scenarioName: schema.scenarios.name,
        })
        .from(schema.runs)
        .leftJoin(schema.scenarios, eq(schema.runs.scenarioId, schema.scenarios.id))
        .where(eq(schema.runs.workspaceId, access.workspace.id))
        .orderBy(desc(schema.runs.startedAt))
        .limit(10);

      return NextResponse.json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                rows.map((r) => ({
                  run_id: r.id,
                  scenario_name: r.scenarioName,
                  status: r.status,
                  passed: r.passed,
                  failed: r.failed,
                  total_tests: r.totalTests,
                  report_url: appUrl ? `${appUrl}/runs/${r.id}` : `/runs/${r.id}`,
                  started_at: r.startedAt,
                })),
              ),
            },
          ],
        },
      });
    }

    if (toolName === 'qualyx.list_integrations') {
      const rows = await db
        .select()
        .from(schema.integrations)
        .where(eq(schema.integrations.workspaceId, access.workspace.id))
        .orderBy(desc(schema.integrations.updatedAt));
      return NextResponse.json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                rows.map((r) => ({
                  id: r.id,
                  type: r.type,
                  name: r.name,
                  enabled: r.enabled,
                  is_default: r.isDefault,
                  notify_on: r.notifyOn,
                  preview: r.configPreview,
                })),
              ),
            },
          ],
        },
      });
    }

    if (toolName === 'qualyx.send_run_report') {
      const runId = String(args.run_id || '');
      const integrationId = String(args.integration_id || '');
      if (!isValidUuid(runId) || !isValidUuid(integrationId)) {
        return NextResponse.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Valid run_id and integration_id UUIDs required' },
        });
      }

      const [run] = await db
        .select()
        .from(schema.runs)
        .where(and(eq(schema.runs.id, runId), eq(schema.runs.workspaceId, access.workspace.id)))
        .limit(1);
      const [integration] = await db
        .select()
        .from(schema.integrations)
        .where(and(eq(schema.integrations.id, integrationId), eq(schema.integrations.workspaceId, access.workspace.id)))
        .limit(1);

      if (!run || !integration) {
        return NextResponse.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32004, message: 'Run or integration not found' },
        });
      }

      if (!integration.enabled) {
        return NextResponse.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32005, message: 'Integration is currently disabled' },
        });
      }

      const testRows = await db.select().from(schema.testResults).where(eq(schema.testResults.runId, runId));
      let scenarioName = 'QA Run';
      if (run.scenarioId) {
        const [sc] = await db
          .select({ name: schema.scenarios.name })
          .from(schema.scenarios)
          .where(eq(schema.scenarios.id, run.scenarioId))
          .limit(1);
        if (sc) scenarioName = sc.name;
      }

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
        steps: [],
        validations: [],
        error: r.error ?? undefined,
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

      let cfg: Record<string, unknown>;
      try {
        let raw: string;
        try {
          raw = decryptSecret(integration.configEncrypted, undefined, `${integration.id}:${integration.type}`);
        } catch {
          raw = decryptSecret(integration.configEncrypted);
        }
        cfg = JSON.parse(raw) as Record<string, unknown>;
      } catch (err) {
        return NextResponse.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: err instanceof Error ? err.message : 'Failed to decrypt integration config' },
        });
      }

      const outcome = await dispatchStoredIntegration(
        {
          id: integration.id,
          type: integration.type,
          name: integration.name,
          enabled: integration.enabled,
          notifyOn: integration.notifyOn,
          config: cfg,
        },
        runResult,
        scenarioName,
        appUrl ? `${appUrl}/runs/${run.id}` : undefined,
        { forceSend: true },
      );

      await db.transaction(async (tx) => {
        await tx.insert(schema.notificationDeliveries).values({
          runId: run.id,
          integrationId: integration.id,
          channelType: integration.type,
          channelName: integration.name,
          status: outcome.status,
          error: outcome.error ?? null,
        });
        await audit(tx, access, request, {
          action: 'run.notify',
          targetType: 'run',
          targetId: run.id,
          metadata: { integrationId: integration.id, channelName: integration.name, status: outcome.status, via: 'mcp' },
        });
      });

      return NextResponse.json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(outcome) }],
        },
      });
    }

    return NextResponse.json({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${toolName}` } });
  }

  return NextResponse.json({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method: ${method}` } });
}
