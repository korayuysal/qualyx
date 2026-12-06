import fs from 'node:fs';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { getScreenshotsRoot } from '@/lib/api-auth';
import { requireWorkspaceOf, runWorkspaceId } from '@/lib/workspace';
import { getAppBaseUrl, isValidUuid } from '@/lib/http';
import { isHttpUrl, schema, type TestDataSet } from '@qualyx/core';
import { db } from '@/lib/db';
import { and, asc, desc, eq } from 'drizzle-orm';

function esc(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtDuration(ms: number | null): string {
  if (!ms) return '-';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function extractExecutionError(resultJson: unknown): string | null {
  if (resultJson && typeof resultJson === 'object' && 'error' in resultJson) {
    const err = (resultJson as { error?: unknown }).error;
    if (typeof err === 'string' && err.trim()) return err;
  }
  return null;
}

/** Generated test data as a compact table, so a failure can be reproduced by hand. */
function testDataHtml(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '';
  const data = raw as TestDataSet;
  const people = [
    { role: 'Customer', p: data.customer },
    ...(data.adults ?? []).map((p, i) => ({ role: `Adult ${i + 1}`, p })),
    ...(data.children ?? []).map((p, i) => ({ role: `Child ${i + 1}`, p })),
  ].filter((x) => x.p);
  const rows = people
    .map(
      ({ role, p }) =>
        `<tr><td>${esc(role)}</td><td>${esc(`${p.firstName} ${p.lastName}`)}</td><td>${esc(p.email)}</td><td>${esc(p.phone)}</td><td>${esc(p.birthDate)}</td><td>${esc(p.passport?.number ?? '')}</td></tr>`,
    )
    .join('');
  const a = data.customer?.address;
  const address = a ? `${a.street}, ${a.postalCode} ${a.city}, ${a.country}` : '';
  return `<div class="sub"><strong>Test data</strong> <span class="muted">(seed ${esc(String(data.seed ?? ''))}, locale ${esc(String(data.locale ?? ''))})</span>
    <table><tr><th>Role</th><th>Name</th><th>Email</th><th>Phone</th><th>Born</th><th>Passport</th></tr>${rows}</table>
    ${address ? `<div class="muted">Customer address: ${esc(address)}</div>` : ''}</div>`;
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const gate = await requireWorkspaceOf(request, 'read', () => runWorkspaceId(id), 'Run not found');
  if (!gate.ok) return gate.response;
  const { access } = gate;
  if (!isValidUuid(id)) {
    return NextResponse.json({ error: 'Run not found' }, { status: 404 });
  }

  const format = new URL(request.url).searchParams.get('format') || 'html';

  const [run] = await db
    .select()
    .from(schema.runs)
    .where(and(eq(schema.runs.id, id), eq(schema.runs.workspaceId, access.workspace.id)))
    .limit(1);

  if (!run) return NextResponse.json({ error: 'Run not found' }, { status: 404 });

  let scenarioName = 'QA Run';
  let scenarioUrl: string | null = null;
  if (run.scenarioId) {
    const [sc] = await db
      .select({ name: schema.scenarios.name, url: schema.scenarios.url })
      .from(schema.scenarios)
      .where(eq(schema.scenarios.id, run.scenarioId))
      .limit(1);
    if (sc) {
      scenarioName = sc.name;
      scenarioUrl = sc.url;
    }
  }

  const results = await db
    .select()
    .from(schema.testResults)
    .where(eq(schema.testResults.runId, id))
    .orderBy(asc(schema.testResults.completedAt));

  const deliveries = await db
    .select()
    .from(schema.notificationDeliveries)
    .where(eq(schema.notificationDeliveries.runId, id))
    .orderBy(desc(schema.notificationDeliveries.deliveredAt));

  const appUrl = getAppBaseUrl();
  const shotDir = path.join(getScreenshotsRoot(), id);
  let screenshots: string[] = [];
  if (fs.existsSync(shotDir)) {
    screenshots = fs
      .readdirSync(shotDir)
      .filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f))
      .map((f) => `${appUrl}/api/v1/qa/runs/${id}/screenshots/${encodeURIComponent(f)}`);
  }

  const executionError = extractExecutionError(run.resultJson);
  const isFailed = run.status === 'failed' || run.failed > 0;
  const isPassed = run.status === 'completed' && run.failed === 0;
  const passRate = run.totalTests > 0 ? Math.round((run.passed / run.totalTests) * 100) : 0;

  if (format === 'json') {
    return NextResponse.json({
      run_id: run.id,
      scenario_name: scenarioName,
      target_url: scenarioUrl,
      status: run.status,
      outcome: run.status === 'running' ? 'running' : run.status === 'cancelled' ? 'cancelled' : isFailed ? 'failed' : 'passed',
      execution_error: executionError,
      pass_rate: passRate,
      total_tests: run.totalTests,
      passed: run.passed,
      failed: run.failed,
      skipped: run.skipped,
      duration_ms: run.duration,
      triggered_by: run.triggeredBy,
      started_at: run.startedAt.toISOString(),
      completed_at: run.completedAt?.toISOString() ?? null,
      screenshots,
      results: results.map((r) => ({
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
        test_data: r.testDataJson ?? null,
      })),
      notifications: deliveries.map((d) => ({
        channel_type: d.channelType,
        channel_name: d.channelName,
        status: d.status,
        error: d.error,
        delivered_at: d.deliveredAt.toISOString(),
      })),
    });
  }

  const accentColor =
    run.status === 'running'
      ? '#eab308'
      : run.status === 'cancelled'
      ? '#64748b'
      : isPassed
      ? '#10b981'
      : '#ef4444';
  const statusLabel =
    run.status === 'running'
      ? 'RUNNING'
      : run.status === 'cancelled'
      ? 'CANCELLED'
      : isFailed
      ? 'FAILED'
      : 'PASSED';
  const badgeClass = isPassed ? 'passed' : isFailed ? 'failed' : 'skipped';

  const safeTargetHtml =
    scenarioUrl && isHttpUrl(scenarioUrl)
      ? ` · Target: <a href="${esc(scenarioUrl)}" rel="noopener noreferrer" style="color:#60a5fa">${esc(scenarioUrl)}</a>`
      : scenarioUrl
      ? ` · Target: ${esc(scenarioUrl)}`
      : '';

  const testRowsHtml = results
    .map((r) => {
      const steps = Array.isArray(r.stepsJson)
        ? (r.stepsJson as Array<{ step?: string; status?: string }>)
            .map(
              (s) =>
                `<li><span style="color:${s.status === 'passed' ? '#10b981' : '#ef4444'}">${s.status === 'passed' ? '✓' : '✗'}</span> ${esc(String(s.step || ''))}</li>`,
            )
            .join('')
        : '';
      const vals = Array.isArray(r.validationsJson)
        ? (r.validationsJson as Array<{ validation?: string; passed?: boolean; skipped?: boolean; details?: string }>)
            .map(
              (v) =>
                `<li><span style="color:${v.skipped ? '#94a3b8' : v.passed ? '#10b981' : '#ef4444'}">${v.skipped ? '○ not checked:' : v.passed ? '✓' : '✗'}</span> ${esc(String(v.validation || ''))}${v.details ? ` <span style="color:#94a3b8">— ${esc(v.details)}</span>` : ''}</li>`,
            )
            .join('')
        : '';
      return `
        <div class="card">
          <div class="row-head">
            <div>
              <span class="pill ${esc(r.status)}">${esc(r.status.toUpperCase())}</span>
              <strong>${esc(r.ruleName)}</strong>
              <span class="muted">${esc(r.appName)} · ${esc(r.severity)}</span>
            </div>
            <span class="muted">${fmtDuration(r.duration)}</span>
          </div>
          ${r.error ? `<pre class="err">${esc(r.error)}</pre>` : ''}
          ${steps ? `<div class="sub"><strong>Steps</strong><ul>${steps}</ul></div>` : ''}
          ${vals ? `<div class="sub"><strong>Validations</strong><ul>${vals}</ul></div>` : ''}
          ${testDataHtml(r.testDataJson)}
        </div>
      `;
    })
    .join('');

  const deliveriesHtml = deliveries
    .map(
      (d) =>
        `<tr><td>${esc(d.channelType.toUpperCase())}</td><td>${esc(d.channelName)}</td><td><span class="pill ${d.status === 'sent' ? 'passed' : d.status === 'failed' ? 'failed' : 'skipped'}">${esc(d.status.toUpperCase())}</span></td><td>${esc(d.error || '—')}</td><td>${esc(d.deliveredAt.toISOString())}</td></tr>`,
    )
    .join('');

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Qualyx QA Report — ${esc(scenarioName)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #090d16; color: #e2e8f0; margin: 0; padding: 32px 20px; }
    .wrap { max-width: 960px; margin: 0 auto; }
    .banner { border: 1px solid #1e293b; border-top: 4px solid ${accentColor}; border-radius: 12px; background: #111827; padding: 24px; margin-bottom: 24px; }
    h1 { margin: 0 0 6px; font-size: 24px; }
    h2 { font-size: 16px; margin: 24px 0 12px; color: #cbd5e1; }
    .muted { color: #94a3b8; font-size: 13px; }
    .stats { display: grid; grid-template-columns: repeat(5, 1fr); gap: 12px; margin-top: 20px; }
    .stat { background: #0f172a; border: 1px solid #1e293b; border-radius: 8px; padding: 14px; }
    .stat-v { font-size: 22px; font-weight: 700; }
    .stat-l { font-size: 12px; color: #94a3b8; margin-top: 4px; }
    .card { background: #111827; border: 1px solid #1e293b; border-radius: 10px; padding: 16px; margin-bottom: 12px; }
    .row-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
    .pill { display: inline-block; border-radius: 999px; padding: 2px 8px; font-size: 11px; font-weight: 600; margin-right: 8px; }
    .pill.passed { background: #064e3b; color: #6ee7b7; }
    .pill.failed { background: #7f1d1d; color: #fca5a5; }
    .pill.skipped { background: #1e293b; color: #94a3b8; }
    .err { background: #450a0a; border: 1px solid #7f1d1d; color: #fecaca; padding: 10px; border-radius: 6px; font-size: 12px; white-space: pre-wrap; margin-top: 10px; }
    .sub { margin-top: 10px; font-size: 13px; }
    .sub ul { margin: 6px 0 0; padding-left: 18px; }
    .sub li { margin-bottom: 4px; }
    table { width: 100%; border-collapse: collapse; background: #111827; border: 1px solid #1e293b; border-radius: 10px; overflow: hidden; font-size: 13px; }
    th, td { padding: 10px 12px; border-bottom: 1px solid #1e293b; text-align: left; }
    th { background: #0f172a; color: #94a3b8; font-weight: 600; }
    .footer { margin-top: 32px; text-align: center; color: #64748b; font-size: 12px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="banner">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:16px;">
        <div>
          <h1>${esc(scenarioName)}</h1>
          <div class="muted">
            Run ID: ${esc(run.id)} · Triggered: ${esc(run.triggeredBy)} · Started: ${esc(run.startedAt.toISOString())}${safeTargetHtml}
          </div>
        </div>
        <span class="pill ${badgeClass}" style="font-size:13px;padding:4px 12px">${statusLabel}</span>
      </div>
      ${executionError ? `<pre class="err">${esc(executionError)}</pre>` : ''}
      <div class="stats">
        <div class="stat"><div class="stat-v">${run.totalTests}</div><div class="stat-l">Total Checks</div></div>
        <div class="stat"><div class="stat-v" style="color:#10b981">${run.passed}</div><div class="stat-l">Passed</div></div>
        <div class="stat"><div class="stat-v" style="color:#ef4444">${run.failed}</div><div class="stat-l">Failed</div></div>
        <div class="stat"><div class="stat-v">${passRate}%</div><div class="stat-l">Pass Rate</div></div>
        <div class="stat"><div class="stat-v">${fmtDuration(run.duration)}</div><div class="stat-l">Duration</div></div>
      </div>
    </div>

    <h2>Test Execution Details (${results.length})</h2>
    ${testRowsHtml || '<div class="card muted">No individual test results recorded yet.</div>'}

    ${deliveries.length > 0 ? `
      <h2>Notification Deliveries (${deliveries.length})</h2>
      <table>
        <thead><tr><th>Channel</th><th>Name</th><th>Status</th><th>Details</th><th>Delivered (UTC)</th></tr></thead>
        <tbody>${deliveriesHtml}</tbody>
      </table>
    ` : ''}

    <div class="footer">Qualyx QA Report</div>
  </div>
</body>
</html>`;

  return new NextResponse(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Disposition': `inline; filename="qualyx-report-${id.slice(0, 8)}.html"`,
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:;",
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
