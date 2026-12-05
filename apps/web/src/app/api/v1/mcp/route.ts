import { NextResponse } from 'next/server';
import { verifyApiOrSession } from '@/lib/api-auth';
import { db } from '@/lib/db';
import { getBoss, JOB_RUN_SCENARIO } from '@/lib/queue';
import { deriveScenarioName, schema } from '@qualyx/core';
import { desc, eq } from 'drizzle-orm';

const MCP_TOOLS = [
  {
    name: 'qualyx.run_qa_test',
    description:
      'Run an AI-powered Playwright QA verification against a web URL using a plain-English task description and acceptance criteria.',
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
    name: 'qualyx.get_qa_report',
    description: 'Fetch live status, pass/fail findings, and screenshot URLs for a Qualyx QA run.',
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

  if (method === 'initialize') {
    return NextResponse.json({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-03-26',
        serverInfo: { name: 'qualyx-qa-mcp', version: '1.0.0' },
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
      const name = String(args.name || '') || deriveScenarioName(taskDescription, url);
      const prompt =
        criteria.length > 0
          ? `${taskDescription}\n\nAcceptance Criteria:\n${criteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}`
          : taskDescription;

      const [scenario] = await db
        .insert(schema.scenarios)
        .values({ name, url, prompt, description: 'Triggered via Qualyx MCP' })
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
              text: JSON.stringify({ run_id: run.id, scenario_id: scenario.id, status: 'running' }),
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
      const results = await db.select().from(schema.testResults).where(eq(schema.testResults.runId, runId));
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
                findings: results.map((r) => ({
                  rule_name: r.ruleName,
                  status: r.status,
                  severity: r.severity,
                  error: r.error,
                })),
              }),
            },
          ],
        },
      });
    }

    if (toolName === 'qualyx.list_recent_runs') {
      const rows = await db.select().from(schema.runs).orderBy(desc(schema.runs.startedAt)).limit(10);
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
                  status: r.status,
                  passed: r.passed,
                  failed: r.failed,
                  started_at: r.startedAt,
                })),
              ),
            },
          ],
        },
      });
    }

    return NextResponse.json({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${toolName}` } });
  }

  return NextResponse.json({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method: ${method}` } });
}
