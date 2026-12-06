'use client';

import { useEffect, useState, useRef } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { LocalTime } from '@/components/local-time';

interface RunData {
  id: string;
  scenarioId: string | null;
  status: string;
  executionError?: string | null;
  totalTests: number;
  passed: number;
  failed: number;
  skipped: number;
  duration: number | null;
  triggeredBy: string;
  startedAt: string;
  completedAt: string | null;
}

interface TestResultData {
  id: string;
  ruleId: string;
  ruleName: string;
  appName: string;
  status: string;
  severity: string;
  duration: number;
  error: string | null;
  screenshot: string | null;
  retryCount: number;
  stepsJson: unknown;
  validationsJson: unknown;
  completedAt: string;
}

interface ScreenshotItem {
  filename: string;
  url: string;
}

interface DeliveryItem {
  id: string;
  channelType: string;
  channelName: string;
  status: string;
  error: string | null;
  deliveredAt: string;
}

interface IntegrationOption {
  id: string;
  type: string;
  name: string;
  enabled: boolean;
}

function StepsDisplay({ steps }: { steps: unknown }) {
  if (!steps || !Array.isArray(steps) || steps.length === 0) return null;
  const typedSteps = steps as Array<{ step: string; status: string; duration?: number; error?: string }>;
  return (
    <div>
      <div className="mb-1.5 text-xs font-medium text-gray-400">Execution Steps</div>
      <div className="space-y-1">
        {typedSteps.map((step, i) => (
          <div key={i} className="flex items-start justify-between gap-2 rounded bg-gray-950/60 px-2.5 py-1.5 text-xs">
            <div className="flex items-start gap-2">
              <span className={step.status === 'passed' ? 'text-green-400' : 'text-red-400'}>
                {step.status === 'passed' ? '✓' : '✗'}
              </span>
              <div>
                <span className="text-gray-200">{step.step}</span>
                {step.error && <p className="mt-0.5 text-red-300">{step.error}</p>}
              </div>
            </div>
            {step.duration ? (
              <span className="font-mono text-[11px] text-gray-500">
                {(step.duration / 1000).toFixed(1)}s
              </span>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}

function ValidationsDisplay({ validations }: { validations: unknown }) {
  if (!validations || !Array.isArray(validations) || validations.length === 0) return null;
  const typedValidations = validations as Array<{ validation: string; passed: boolean; skipped?: boolean; details?: string }>;
  return (
    <div>
      <div className="mb-1.5 text-xs font-medium text-gray-400">Acceptance Validations</div>
      <div className="space-y-1">
        {typedValidations.map((v, i) => (
          <div key={i} className="flex items-start gap-2 rounded bg-gray-950/60 px-2.5 py-1.5 text-xs">
            <span className={v.skipped ? 'text-gray-400' : v.passed ? 'text-green-400' : 'text-red-400'}>
              {v.skipped ? '○' : v.passed ? '✓' : '✗'}
            </span>
            <div>
              <span className="text-gray-200">{v.validation}</span>
              {v.details && <p className="mt-0.5 text-gray-500">{v.details}</p>}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function RunDetail({
  run: initialRun,
  scenarioName,
  scenarioUrl,
  initialTestResults,
  screenshots,
  initialDeliveries,
  integrations,
}: {
  run: RunData;
  scenarioName: string;
  scenarioUrl: string | null;
  initialTestResults: TestResultData[];
  screenshots: ScreenshotItem[];
  initialDeliveries: DeliveryItem[];
  integrations: IntegrationOption[];
}) {
  const router = useRouter();
  const [run, setRun] = useState(initialRun);
  const [testResults, setTestResults] = useState(initialTestResults);
  const [deliveries, setDeliveries] = useState(initialDeliveries);
  const [expandedTest, setExpandedTest] = useState<string | null>(
    initialTestResults.find((t) => t.status === 'failed')?.id ?? initialTestResults[0]?.id ?? null,
  );
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [rerunning, setRerunning] = useState(false);
  const [selectedIntegrationId, setSelectedIntegrationId] = useState(integrations[0]?.id ?? '');
  const [sendingNotify, setSendingNotify] = useState(false);
  const [notifyBanner, setNotifyBanner] = useState<{ ok: boolean; text: string } | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);
  const delayedRefreshRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Sync deliveries when router.refresh() brings updated server props after run completion
  useEffect(() => {
    setDeliveries(initialDeliveries);
  }, [initialDeliveries]);

  useEffect(() => {
    setRun(initialRun);
  }, [initialRun]);

  // Clear pending delayed refresh only on unmount (not when run.status changes)
  useEffect(() => {
    return () => {
      if (delayedRefreshRef.current) clearTimeout(delayedRefreshRef.current);
    };
  }, []);

  useEffect(() => {
    if (run.status !== 'running') return;

    const es = new EventSource(`/api/runs/${run.id}/stream`);
    eventSourceRef.current = es;

    es.addEventListener('run-status', (e) => {
      const data = JSON.parse(e.data);
      setRun((prev) => ({ ...prev, ...data }));
    });

    es.addEventListener('test-result', (e) => {
      const result = JSON.parse(e.data);
      setTestResults((prev) => {
        if (prev.some((tr) => tr.id === result.id)) return prev;
        return [...prev, result];
      });
    });

    es.addEventListener('run-complete', (e) => {
      const data = JSON.parse(e.data);
      setRun((prev) => ({ ...prev, status: data.status }));
      es.close();
      router.refresh();
      if (delayedRefreshRef.current) clearTimeout(delayedRefreshRef.current);
      delayedRefreshRef.current = setTimeout(() => router.refresh(), 2000);
    });

    es.addEventListener('error', () => {
      es.close();
    });

    return () => {
      es.close();
    };
  }, [run.id, run.status, router]);

  async function handleCancel() {
    setCancelling(true);
    const res = await fetch(`/api/runs/${run.id}/cancel`, { method: 'POST' });
    if (res.ok) {
      setRun((prev) => ({ ...prev, status: 'cancelled' }));
      eventSourceRef.current?.close();
    }
    setCancelling(false);
  }

  async function handleRerun() {
    if (!run.scenarioId) return;
    setRerunning(true);
    const res = await fetch('/api/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenarioId: run.scenarioId }),
    });
    if (res.ok) {
      const { runId } = await res.json();
      router.push(`/runs/${runId}`);
    } else {
      setRerunning(false);
    }
  }

  async function handleSendToChannel() {
    if (!selectedIntegrationId) return;
    setSendingNotify(true);
    setNotifyBanner(null);
    const res = await fetch(`/api/runs/${run.id}/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ integrationId: selectedIntegrationId }),
    });
    const data = await res.json();
    if (data.delivery) {
      setDeliveries((prev) => [data.delivery, ...prev]);
    }
    setNotifyBanner(
      data.ok
        ? { ok: true, text: `Report sent to ${data.delivery?.channelName ?? 'channel'}!` }
        : { ok: false, text: `Delivery failed: ${data.delivery?.error || data.error || 'Unknown error'}` },
    );
    setSendingNotify(false);
  }

  const statusColor: Record<string, string> = {
    running: 'bg-yellow-900/50 text-yellow-300',
    completed: 'bg-green-900/50 text-green-300',
    failed: 'bg-red-900/50 text-red-300',
    cancelled: 'bg-gray-700/50 text-gray-300',
  };

  const testStatusColor: Record<string, string> = {
    passed: 'text-green-400',
    failed: 'text-red-400',
    skipped: 'text-gray-500',
  };

  const completedTests = testResults.length;
  const progressPercent = run.totalTests > 0 ? Math.round((completedTests / run.totalTests) * 100) : 0;
  const passRate = run.totalTests > 0 ? Math.round((run.passed / run.totalTests) * 100) : 0;

  return (
    <>
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-bold">{scenarioName}</h1>
            <span className={`rounded-full px-3 py-0.5 text-xs font-semibold ${statusColor[run.status] || ''}`}>
              {run.status === 'running' ? 'Running...' : run.status.toUpperCase()}
            </span>
          </div>
          <p className="mt-1 text-sm text-gray-400">
            Started <LocalTime iso={run.startedAt} />
            {' · '}
            <span className="capitalize">{run.triggeredBy}</span>
            {scenarioUrl && (
              <>
                {' · '}
                <a
                  href={scenarioUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="text-blue-400 hover:underline"
                >
                  {scenarioUrl}
                </a>
              </>
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <a
            href={`/api/runs/${run.id}/report?format=html`}
            target="_blank"
            rel="noreferrer"
            className="rounded-md border border-gray-700 bg-gray-900 px-3 py-1.5 text-xs font-medium text-gray-200 hover:bg-gray-800"
          >
            HTML Report
          </a>
          <a
            href={`/api/runs/${run.id}/report?format=json`}
            target="_blank"
            rel="noreferrer"
            className="rounded-md border border-gray-700 bg-gray-900 px-3 py-1.5 text-xs font-medium text-gray-200 hover:bg-gray-800"
          >
            JSON
          </a>
          {run.scenarioId && run.status !== 'running' && (
            <button
              onClick={handleRerun}
              disabled={rerunning}
              className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50"
            >
              {rerunning ? 'Starting...' : 'Re-run'}
            </button>
          )}
          {run.status === 'running' && (
            <button
              onClick={handleCancel}
              disabled={cancelling}
              className="rounded-md border border-red-800 px-3 py-1.5 text-xs font-medium text-red-400 hover:bg-red-900/30 disabled:opacity-50"
            >
              {cancelling ? 'Cancelling...' : 'Cancel Run'}
            </button>
          )}
        </div>
      </div>

      {/* Live Progress Bar */}
      {run.status === 'running' && run.totalTests > 0 && (
        <div>
          <div className="mb-1 flex justify-between text-xs text-gray-400">
            <span>{completedTests} / {run.totalTests} checks completed</span>
            <span>{progressPercent}%</span>
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-gray-800">
            <div
              className="h-full rounded-full bg-blue-500 transition-all duration-500"
              style={{ width: `${progressPercent}%` }}
            />
          </div>
        </div>
      )}

      {/* Execution error banner if run failed before individual checks */}
      {run.executionError && (
        <div className="rounded-lg border border-red-800 bg-red-950/40 p-4">
          <div className="text-xs font-semibold uppercase text-red-300">Execution Error</div>
          <pre className="mt-1 whitespace-pre-wrap text-xs text-red-200">{run.executionError}</pre>
        </div>
      )}

      {/* Summary KPIs */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-5">
        <div className="rounded-lg border border-gray-800 bg-gray-900/50 p-4">
          <div className="text-2xl font-bold">{run.totalTests}</div>
          <div className="text-xs text-gray-400">Total Checks</div>
        </div>
        <div className="rounded-lg border border-gray-800 bg-gray-900/50 p-4">
          <div className="text-2xl font-bold text-green-400">{run.passed}</div>
          <div className="text-xs text-gray-400">Passed</div>
        </div>
        <div className="rounded-lg border border-gray-800 bg-gray-900/50 p-4">
          <div className="text-2xl font-bold text-red-400">{run.failed}</div>
          <div className="text-xs text-gray-400">Failed</div>
        </div>
        <div className="rounded-lg border border-gray-800 bg-gray-900/50 p-4">
          <div className={`text-2xl font-bold ${passRate === 100 && run.totalTests > 0 ? 'text-emerald-400' : run.failed > 0 ? 'text-amber-300' : 'text-gray-200'}`}>
            {passRate}%
          </div>
          <div className="text-xs text-gray-400">Pass Rate</div>
        </div>
        <div className="rounded-lg border border-gray-800 bg-gray-900/50 p-4">
          <div className="text-2xl font-bold">
            {run.duration ? `${(run.duration / 1000).toFixed(1)}s` : '-'}
          </div>
          <div className="text-xs text-gray-400">Duration</div>
        </div>
      </div>

      {/* Screenshots Gallery */}
      {screenshots.length > 0 && (
        <div className="space-y-3">
          <h2 className="text-lg font-semibold">Visual Evidence ({screenshots.length})</h2>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
            {screenshots.map((shot) => (
              <button
                key={shot.filename}
                type="button"
                onClick={() => setLightboxUrl(shot.url)}
                className="group overflow-hidden rounded-lg border border-gray-800 bg-gray-900 text-left transition hover:border-blue-500"
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={shot.url}
                  alt={shot.filename}
                  className="h-44 w-full object-cover object-top transition group-hover:scale-[1.02]"
                />
                <div className="truncate border-t border-gray-800 px-3 py-2 font-mono text-xs text-gray-400">
                  {shot.filename}
                </div>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Test Results */}
      <div>
        <h2 className="mb-3 text-lg font-semibold">Check Results</h2>
        {testResults.length === 0 ? (
          <div className="rounded-lg border border-gray-800 bg-gray-900/50 p-8 text-center">
            <p className="text-gray-400">
              {run.status === 'running' ? 'Waiting for browser execution results...' : 'No check results recorded'}
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {testResults.map((tr) => (
              <div key={tr.id} className="rounded-lg border border-gray-800 bg-gray-900/30">
                <button
                  onClick={() => setExpandedTest(expandedTest === tr.id ? null : tr.id)}
                  className="flex w-full items-center justify-between px-4 py-3 text-left hover:bg-gray-900/60"
                >
                  <div className="flex items-center gap-3">
                    <span className={`text-xs font-semibold ${testStatusColor[tr.status] || 'text-gray-400'}`}>
                      {tr.status.toUpperCase()}
                    </span>
                    <div>
                      <span className="text-sm font-medium text-gray-200">{tr.ruleName}</span>
                      <span className="ml-2 text-xs text-gray-500">{tr.appName}</span>
                    </div>
                  </div>
                  <div className="flex items-center gap-3 text-xs text-gray-500">
                    {tr.retryCount > 0 && (
                      <span className="rounded bg-yellow-900/30 px-1.5 py-0.5 text-yellow-400">
                        {tr.retryCount} {tr.retryCount === 1 ? 'retry' : 'retries'}
                      </span>
                    )}
                    <span className="rounded bg-gray-800 px-1.5 py-0.5 uppercase">{tr.severity}</span>
                    <span>{tr.duration ? `${(tr.duration / 1000).toFixed(1)}s` : '-'}</span>
                    <span>{expandedTest === tr.id ? '▼' : '▶'}</span>
                  </div>
                </button>

                {expandedTest === tr.id && (
                  <div className="space-y-3 border-t border-gray-800 px-4 py-3">
                    {tr.error && (
                      <div className="rounded-md border border-red-900/50 bg-red-900/20 p-3">
                        <div className="mb-1 text-xs font-medium text-red-400">Error</div>
                        <pre className="whitespace-pre-wrap text-xs text-red-200">{tr.error}</pre>
                      </div>
                    )}
                    <StepsDisplay steps={tr.stepsJson} />
                    <ValidationsDisplay validations={tr.validationsJson} />
                    {tr.screenshot && !tr.screenshot.includes('/') && (
                      <div>
                        <div className="mb-1.5 text-xs font-medium text-gray-400">Captured Screenshot</div>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={`/api/v1/qa/runs/${run.id}/screenshots/${encodeURIComponent(tr.screenshot)}`}
                          alt={tr.ruleName}
                          onClick={() =>
                            setLightboxUrl(
                              `/api/v1/qa/runs/${run.id}/screenshots/${encodeURIComponent(tr.screenshot!)}`,
                            )
                          }
                          className="max-h-72 cursor-pointer rounded-md border border-gray-800"
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Notification Deliveries & Send-on-Demand */}
      <div className="rounded-xl border border-gray-800 bg-gray-900/40 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">Report Notifications</h2>
            <p className="text-xs text-gray-400">
              Channel deliveries triggered for this run — or forward this report to Slack, Teams, Telegram, Email, or SMS right now.
            </p>
          </div>
          {integrations.length > 0 ? (
            <div className="flex items-center gap-2">
              <select
                value={selectedIntegrationId}
                onChange={(e) => setSelectedIntegrationId(e.target.value)}
                className="rounded border border-gray-700 bg-gray-950 px-2.5 py-1.5 text-xs text-gray-200"
              >
                {integrations.map((ch) => (
                  <option key={ch.id} value={ch.id}>
                    [{ch.type.toUpperCase()}] {ch.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={handleSendToChannel}
                disabled={sendingNotify || !selectedIntegrationId}
                className="rounded bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50"
              >
                {sendingNotify ? 'Sending...' : 'Send Report'}
              </button>
            </div>
          ) : (
            <Link href="/integrations" className="text-xs text-blue-400 hover:underline">
              Configure Channels →
            </Link>
          )}
        </div>

        {notifyBanner && (
          <div
            className={`rounded border px-3 py-2 text-xs ${
              notifyBanner.ok
                ? 'border-green-800 bg-green-900/30 text-green-200'
                : 'border-red-800 bg-red-900/30 text-red-200'
            }`}
          >
            {notifyBanner.text}
          </div>
        )}

        {deliveries.length === 0 ? (
          <p className="text-xs text-gray-500">No channel notifications dispatched for this run yet.</p>
        ) : (
          <div className="divide-y divide-gray-800 rounded-lg border border-gray-800">
            {deliveries.map((d) => (
              <div key={d.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs">
                <div className="flex items-center gap-2">
                  <span className="rounded bg-gray-800 px-1.5 py-0.5 font-mono text-[11px] uppercase text-gray-300">
                    {d.channelType}
                  </span>
                  <span className="font-medium text-gray-200">{d.channelName}</span>
                  {d.error && <span className="text-red-300">— {d.error}</span>}
                </div>
                <div className="flex items-center gap-3">
                  <span
                    className={`rounded-full px-2 py-0.5 font-medium ${
                      d.status === 'sent'
                        ? 'bg-green-900/40 text-green-300'
                        : d.status === 'failed'
                        ? 'bg-red-900/40 text-red-300'
                        : 'bg-gray-800 text-gray-400'
                    }`}
                  >
                    {d.status.toUpperCase()}
                  </span>
                  <span className="text-gray-500">
                    <LocalTime iso={d.deliveredAt} />
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Lightbox Modal */}
      {lightboxUrl && (
        <div
          onClick={() => setLightboxUrl(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-6"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={lightboxUrl}
            alt="Full screenshot preview"
            className="max-h-[90vh] max-w-[92vw] rounded-lg border border-gray-700 shadow-2xl"
          />
        </div>
      )}

      <div>
        <Link href="/runs" className="text-sm text-blue-400 hover:text-blue-300">
          ← Back to all runs
        </Link>
      </div>
    </>
  );
}
