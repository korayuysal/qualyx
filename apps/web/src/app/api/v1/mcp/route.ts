import fs from 'node:fs';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { verifyApiOrSession, getScreenshotsRoot } from '@/lib/api-auth';
import { db } from '@/lib/db';
import { getBoss, JOB_RUN_SCENARIO } from '@/lib/queue';
import { computeNextRunAt, validateCron } from '@/lib/cron';
import {
  compileQaBriefToFlow,
  decryptSecret,
  deriveScenarioName,
  dispatchStoredIntegration,
  parseNaturalSchedule,
  schema,
  type RunResult,
} from '@qualyx/core';
import { asc, desc, eq } from 'drizzle-orm';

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
        url: { type: 'string', description: 'Optional explicit target URL if not inside brief' },
        name: { type: 'string', description: 'Optional scenario name' },
        run_now: { type: 'boolean', description: 'Whether to start an immediate Playwright run (default false)' },
        callback_url: { type: 'string', description: 'Optional webhook URL to receive completion report' },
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
        url: { type: 'string', description: 'Target preview or staging URL to test' },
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
          description: 'Optional list of Qualyx integration IDs to notify',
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

export async function POST(request: Request) {
  const identity = await verifyApiOrSession(request);
  if (!identity.authorized) {
    return NextResponse.json(
      { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized: Bearer QUALYX_API_KEY required' } },
      { status: 401 },
    );
  }

  const body = await request.json();
  const id = body?.id ?? 1;
  const method = String(body?.method || '');
  const params = (body?.params || {}) as Record<string, unknown>;
  const appUrl = (process.env.APP_URL || process.env.AUTH_URL || 'https://qualyx.korayuysal.com').replace(/\/$/, '');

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

    if (toolName === 'qualyx.create_qa_flow') {
      const brief = String(args.brief || '').trim();
      if (!brief) {
        return NextResponse.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'brief is required' },
        });
      }
      const compiled = compileQaBriefToFlow({
        brief,
        url: typeof args.url === 'string' ? args.url : undefined,
        name: typeof args.name === 'string' ? args.name : undefined,
      });
      if (!compiled.url) {
        return NextResponse.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'No URL found in brief; pass url argument' },
        });
      }

      const enabledIntegrations = await db
        .select()
        .from(schema.integrations)
        .where(eq(schema.integrations.enabled, true));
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

      const [scenario] = await db
        .insert(schema.scenarios)
        .values({
          name: compiled.name,
          description: compiled.summary,
          prompt: compiled.prompt,
          url: compiled.url,
          severity: compiled.severity,
          stepsJson: compiled.steps,
          validationsJson: compiled.validations,
          notificationChannelIds: channelIds,
          notifyOn: compiled.notifyOn,
        })
        .returning();

      let scheduleId: string | null = null;
      if (compiled.schedule && validateCron(compiled.schedule.cronExpression).valid) {
        const [sched] = await db
          .insert(schema.schedules)
          .values({
            scenarioId: scenario.id,
            cronExpression: compiled.schedule.cronExpression,
            humanSchedule: compiled.schedule.humanLabel,
            notificationChannelIds: channelIds,
            enabled: true,
            nextRunAt: computeNextRunAt(compiled.schedule.cronExpression),
          })
          .returning();
        scheduleId = sched.id;
      }

      let runId: string | null = null;
      if (args.run_now === true) {
        const [run] = await db
          .insert(schema.runs)
          .values({ scenarioId: scenario.id, status: 'running', triggeredBy: 'api' })
          .returning();
        runId = run.id;
        const boss = await getBoss();
        await boss.send(
          JOB_RUN_SCENARIO,
          {
            runId: run.id,
            scenarioId: scenario.id,
            callbackUrl: typeof args.callback_url === 'string' ? args.callback_url : undefined,
            externalRef: typeof args.external_ref === 'string' ? args.external_ref : undefined,
            notificationChannelIds: channelIds,
          },
          { id: run.id },
        );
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
                report_url: runId ? `${appUrl}/runs/${runId}` : null,
                compiled_flow: compiled,
                matched_channel_ids: channelIds,
              }),
            },
          ],
        },
      });
    }

    if (toolName === 'qualyx.run_qa_test') {
      const url = String(args.url || '');
      const taskDescription = String(args.task_description || '');
      if (!url || !taskDescription) {
        return NextResponse.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'url and task_description are required' },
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

      const [scenario] = await db
        .insert(schema.scenarios)
        .values({
          name,
          url,
          prompt,
          severity: compiled.severity,
          stepsJson: compiled.steps,
          validationsJson: validations,
          description: 'Triggered via Qualyx MCP',
        })
        .returning();

      const [run] = await db
        .insert(schema.runs)
        .values({ scenarioId: scenario.id, status: 'running', triggeredBy: 'api' })
        .returning();

      const boss = await getBoss();
      await boss.send(
        JOB_RUN_SCENARIO,
        {
          runId: run.id,
          scenarioId: scenario.id,
          callbackUrl: typeof args.callback_url === 'string' ? args.callback_url : undefined,
          externalRef: typeof args.external_ref === 'string' ? args.external_ref : undefined,
        },
        { id: run.id },
      );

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
                report_url: `${appUrl}/runs/${run.id}`,
              }),
            },
          ],
        },
      });
    }

    if (toolName === 'qualyx.schedule_qa_flow') {
      const scenarioId = String(args.scenario_id || '');
      const scheduleText = String(args.schedule || '').trim();
      const parsed = parseNaturalSchedule(scheduleText);
      const cron = parsed?.cronExpression ?? scheduleText;
      const cronCheck = validateCron(cron);
      if (!scenarioId || !cronCheck.valid) {
        return NextResponse.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Valid scenario_id and schedule are required' },
        });
      }
      const channelIds = Array.isArray(args.notification_channel_ids)
        ? args.notification_channel_ids.map(String)
        : [];
      const [created] = await db
        .insert(schema.schedules)
        .values({
          scenarioId,
          cronExpression: cron,
          humanSchedule: parsed?.humanLabel ?? cron,
          notificationChannelIds: channelIds,
          enabled: true,
          nextRunAt: computeNextRunAt(cron),
        })
        .returning();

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
      const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId)).limit(1);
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
                passed: run.passed,
                failed: run.failed,
                total_tests: run.totalTests,
                duration_ms: run.duration,
                report_url: `${appUrl}/runs/${run.id}`,
                html_report_url: `${appUrl}/api/runs/${run.id}/report?format=html`,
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
                  report_url: `${appUrl}/runs/${r.id}`,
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
      const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId)).limit(1);
      const [integration] = await db
        .select()
        .from(schema.integrations)
        .where(eq(schema.integrations.id, integrationId))
        .limit(1);

      if (!run || !integration) {
        return NextResponse.json({
          jsonrpc: '2.0',
          id,
          error: { code: -32004, message: 'Run or integration not found' },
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
          steps: [],
          validations: [],
          error: r.error ?? undefined,
          retryCount: r.retryCount,
        })),
      };

      const cfg = JSON.parse(decryptSecret(integration.configEncrypted)) as Record<string, unknown>;
      const outcome = await dispatchStoredIntegration(
        {
          id: integration.id,
          type: integration.type,
          name: integration.name,
          enabled: true,
          notifyOn: integration.notifyOn,
          config: cfg,
        },
        runResult,
        scenarioName,
        `${appUrl}/runs/${run.id}`,
        { forceSend: true },
      );

      await db.insert(schema.notificationDeliveries).values({
        runId: run.id,
        integrationId: integration.id,
        channelType: integration.type,
        channelName: integration.name,
        status: outcome.status,
        error: outcome.error ?? null,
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
