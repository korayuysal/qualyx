'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { TestDataSettings } from '../test-data-settings';

interface IntegrationOption {
  id: string;
  type: string;
  name: string;
  enabled: boolean;
  isDefault: boolean;
  notifyOn: 'failure' | 'always' | 'success';
}

interface CompiledPlan {
  name: string;
  url: string | null;
  severity: 'critical' | 'high' | 'medium' | 'low';
  steps: string[];
  validations: string[];
  schedule: { cronExpression: string; humanLabel: string } | null;
  notificationChannels: string[];
  notifyOn: 'failure' | 'always' | 'success';
  testDataEnabled: boolean;
  summary: string;
}

const STARTER_EXAMPLES = [
  {
    label: 'Checkout + Slack & Telegram',
    brief:
      'Test https://shop.example.com every weekday at 9am: open the catalog, add the first product to cart, proceed to checkout, verify the order summary total is visible with zero console errors, and alert Slack and Telegram if it fails.',
  },
  {
    label: 'Login Health + Email',
    brief:
      'Test https://app.example.com daily at 8:30am: open the login page, confirm the email and password fields render, verify the Sign In button is enabled and page loads cleanly, and send a daily report via Email.',
  },
  {
    label: 'Critical Uptime every 15m + SMS',
    brief:
      'Check https://qualyx.korayuysal.com every 15 minutes: load the homepage, verify the login screen renders without HTTP 500 or JS errors, and notify via SMS and Teams on failure.',
  },
];

const STARTER_YAML = `organization:
  name: My Organization
  defaults:
    timeout: 30000
    retries: 2

apps:
  - name: my-app
    url: https://example.com
    auth:
      type: none

    rules:
      - id: homepage-loads
        name: Homepage loads correctly
        severity: critical
        steps:
          - Navigate to the homepage
          - Wait for the page to fully load
        validations:
          - Page title is visible
          - No JavaScript errors in the console
`;

export default function NewScenarioPage() {
  const router = useRouter();
  const [brief, setBrief] = useState('');
  const [compiling, setCompiling] = useState(false);
  const [plan, setPlan] = useState<CompiledPlan | null>(null);
  const [nextRuns, setNextRuns] = useState<string[]>([]);
  const [unconfiguredTypes, setUnconfiguredTypes] = useState<string[]>([]);

  // Editable flow state
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [urlManual, setUrlManual] = useState(false);
  const [severity, setSeverity] = useState<'critical' | 'high' | 'medium' | 'low'>('medium');
  const [steps, setSteps] = useState<string[]>([]);
  const [validations, setValidations] = useState<string[]>([]);
  const [newStep, setNewStep] = useState('');
  const [newValidation, setNewValidation] = useState('');

  // Schedule & notifications
  const [enableSchedule, setEnableSchedule] = useState(false);
  const [scheduleText, setScheduleText] = useState('');
  const [scheduleCron, setScheduleCron] = useState('');
  const [humanSchedule, setHumanSchedule] = useState('');
  const [integrations, setIntegrations] = useState<IntegrationOption[]>([]);
  const [selectedChannelIds, setSelectedChannelIds] = useState<string[]>([]);
  const [notifyOn, setNotifyOn] = useState<'failure' | 'always' | 'success'>('failure');
  const [testDataEnabled, setTestDataEnabled] = useState(false);
  const [paymentTestMode, setPaymentTestMode] = useState(false);

  // Advanced YAML fallback
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [yaml, setYaml] = useState(STARTER_YAML);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    fetch('/api/integrations')
      .then((r) => (r.ok ? r.json() : []))
      .then((all: IntegrationOption[]) => {
        const list = all.filter((i) => i.type !== 'mailosaur'); // a test inbox, not a report channel
        setIntegrations(list);
        setSelectedChannelIds(list.filter((i) => i.enabled && i.isDefault).map((i) => i.id));
      })
      .catch(() => {});
  }, []);

  async function handleCompile(sourceBrief?: string, resetInferred = false) {
    const text = (sourceBrief ?? brief).trim();
    if (text.length < 3) {
      setError('Describe what you want to test first.');
      return;
    }
    setCompiling(true);
    setError('');
    const overrideUrl = !resetInferred && urlManual && url ? url : undefined;
    const overrideName = !resetInferred && name ? name : undefined;
    try {
      const res = await fetch('/api/v1/qa/flows/compile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ brief: text, url: overrideUrl, name: overrideName }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Could not compile QA flow');
        setCompiling(false);
        return;
      }
      const f: CompiledPlan = data.flow;
      setPlan(f);
      setName(f.name);
      if (resetInferred || !urlManual) {
        setUrl(f.url || '');
        setUrlManual(false);
      } else if (f.url) {
        setUrl(f.url);
      }
      setSeverity(f.severity);
      setSteps(f.steps);
      setValidations(f.validations);
      setNotifyOn(f.notifyOn);
      setTestDataEnabled(f.testDataEnabled);
      if (f.schedule) {
        setEnableSchedule(true);
        setScheduleCron(f.schedule.cronExpression);
        setHumanSchedule(f.schedule.humanLabel);
        setScheduleText(f.schedule.humanLabel);
      } else {
        setEnableSchedule(false);
      }
      setNextRuns(data.nextRuns || []);
      setUnconfiguredTypes(data.unconfiguredChannelTypes || []);
      if (Array.isArray(data.matchedChannelIds) && data.matchedChannelIds.length > 0) {
        setSelectedChannelIds(data.matchedChannelIds);
      }
    } catch {
      setError('Failed to reach flow compiler');
    }
    setCompiling(false);
  }

  function toggleChannel(id: string) {
    setSelectedChannelIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }

  async function submitFlow(runNow: boolean) {
    setSaving(true);
    setError('');

    if (advancedOpen) {
      const res = await fetch('/api/scenarios', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name || 'YAML Scenario',
          yamlContent: yaml,
          notificationChannelIds: selectedChannelIds,
          notifyOn,
        }),
      });
      if (!res.ok) {
        const d = await res.json();
        setError(d.error || 'Failed to create scenario');
        setSaving(false);
        return;
      }
      const { id } = await res.json();
      if (runNow) {
        const runRes = await fetch('/api/runs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scenarioId: id }),
        });
        if (runRes.ok) {
          const { runId } = await runRes.json();
          router.push(`/runs/${runId}`);
          return;
        }
      }
      router.push(`/scenarios/${id}`);
      return;
    }

    if (!brief.trim()) {
      setError('Please describe what you want to test.');
      setSaving(false);
      return;
    }

    const res = await fetch('/api/v1/qa/flows', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        brief,
        name: name || undefined,
        url: url || undefined,
        severity,
        steps: steps.length > 0 ? steps : undefined,
        validations: validations.length > 0 ? validations : undefined,
        enable_schedule: enableSchedule,
        schedule_cron: enableSchedule && scheduleCron ? scheduleCron : undefined,
        schedule_text: enableSchedule && scheduleText ? scheduleText : undefined,
        human_schedule: enableSchedule && humanSchedule ? humanSchedule : undefined,
        notification_channel_ids: selectedChannelIds,
        notify_on: notifyOn,
        test_data: testDataEnabled,
        payment_test_mode: paymentTestMode,
        run_now: runNow,
      }),
    });

    const data = await res.json();
    if (!res.ok) {
      setError(data.error || 'Failed to save QA flow');
      setSaving(false);
      return;
    }

    if (runNow && data.run_id) {
      router.push(`/runs/${data.run_id}`);
    } else {
      router.push(`/scenarios/${data.scenario_id}`);
    }
  }

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Smart QA Flow Builder</h1>
        <p className="mt-1 text-sm text-gray-400">
          Describe what to test, how often to run it, and which channels to notify in plain English — Qualyx automatically builds the full E2E flow for you.
        </p>
      </div>

      {error && (
        <div className="rounded-md border border-red-800 bg-red-900/40 px-4 py-3 text-sm text-red-200">
          {error}
        </div>
      )}

      {!advancedOpen && (
        <div className="space-y-5">
          {/* Plain-English Input Card */}
          <div className="rounded-xl border border-gray-800 bg-gray-900/60 p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="text-sm font-semibold text-gray-200">
                1. Describe your QA test in plain English
              </label>
              <div className="flex flex-wrap gap-1.5">
                {STARTER_EXAMPLES.map((ex) => (
                  <button
                    key={ex.label}
                    type="button"
                    onClick={() => {
                      setBrief(ex.brief);
                      setUrlManual(false);
                      handleCompile(ex.brief, true);
                    }}
                    className="rounded-full border border-gray-700 bg-gray-950 px-2.5 py-1 text-xs text-gray-300 hover:border-blue-600 hover:text-white"
                  >
                    Try: {ex.label}
                  </button>
                ))}
              </div>
            </div>

            <textarea
              value={brief}
              onChange={(e) => setBrief(e.target.value)}
              rows={4}
              className="block w-full rounded-lg border border-gray-700 bg-gray-950 px-3.5 py-2.5 text-sm text-gray-100 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              placeholder="Example: Test https://myapp.com every weekday at 9am: log in, open Billing, verify the current plan badge is visible with zero console errors, and alert Slack and Telegram if anything fails."
            />

            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-gray-500">
                Include a URL, steps, checks, schedule (e.g. &ldquo;every 15 minutes&rdquo;, &ldquo;weekdays at 9am&rdquo;), and channels (Slack, Teams, Telegram, Email, SMS).
              </p>
              <button
                type="button"
                onClick={() => handleCompile()}
                disabled={compiling || !brief.trim()}
                className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50"
              >
                {compiling ? 'Understanding Flow...' : 'Build Flow Plan'}
              </button>
            </div>
          </div>

          {/* Compiled & Editable QA Flow Preview */}
          <div className="rounded-xl border border-gray-800 bg-gray-900/50 p-5 space-y-5">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold uppercase tracking-wider text-gray-400">
                2. Review &amp; Fine-Tune Generated Flow
              </h2>
              {plan && (
                <span className="rounded-full bg-blue-900/40 px-2.5 py-0.5 text-xs text-blue-300">
                  {plan.summary}
                </span>
              )}
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              <div>
                <label className="block text-xs font-medium text-gray-300">Scenario Name</label>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                  placeholder="Auto-generated from description"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-300">Target Website URL</label>
                <input
                  type="url"
                  value={url}
                  onChange={(e) => {
                    setUrl(e.target.value);
                    setUrlManual(e.target.value.trim().length > 0);
                  }}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                  placeholder="https://app.example.com"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-300">Severity</label>
                <select
                  value={severity}
                  onChange={(e) => setSeverity(e.target.value as 'critical' | 'high' | 'medium' | 'low')}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                >
                  <option value="critical">Critical</option>
                  <option value="high">High</option>
                  <option value="medium">Medium</option>
                  <option value="low">Low</option>
                </select>
              </div>
            </div>

            {/* Steps & Validations */}
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="space-y-2 rounded-lg border border-gray-800 bg-gray-950/60 p-3.5">
                <div className="text-xs font-semibold text-gray-300">
                  Browser Steps ({steps.length})
                </div>
                <ol className="space-y-1.5 text-xs">
                  {steps.map((step, idx) => (
                    <li key={idx} className="flex items-start justify-between gap-2 rounded bg-gray-900/80 px-2.5 py-1.5 text-gray-200">
                      <span>{idx + 1}. {step}</span>
                      <button
                        type="button"
                        onClick={() => setSteps((prev) => prev.filter((_, i) => i !== idx))}
                        className="text-gray-500 hover:text-red-400"
                      >
                        ×
                      </button>
                    </li>
                  ))}
                  {steps.length === 0 && (
                    <li className="text-gray-500">Click &ldquo;Build Flow Plan&rdquo; above or add steps below.</li>
                  )}
                </ol>
                <div className="flex gap-1.5 pt-1">
                  <input
                    value={newStep}
                    onChange={(e) => setNewStep(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && newStep.trim()) {
                        e.preventDefault();
                        setSteps((prev) => [...prev, newStep.trim()]);
                        setNewStep('');
                      }
                    }}
                    placeholder="Add a browser step..."
                    className="flex-1 rounded border border-gray-700 bg-gray-900 px-2.5 py-1 text-xs text-gray-100"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (newStep.trim()) {
                        setSteps((prev) => [...prev, newStep.trim()]);
                        setNewStep('');
                      }
                    }}
                    className="rounded border border-gray-700 px-2.5 py-1 text-xs text-gray-300 hover:bg-gray-800"
                  >
                    + Add
                  </button>
                </div>
              </div>

              <div className="space-y-2 rounded-lg border border-gray-800 bg-gray-950/60 p-3.5">
                <div className="text-xs font-semibold text-gray-300">
                  Acceptance Validations ({validations.length})
                </div>
                <ul className="space-y-1.5 text-xs">
                  {validations.map((val, idx) => (
                    <li key={idx} className="flex items-start justify-between gap-2 rounded bg-gray-900/80 px-2.5 py-1.5 text-emerald-200">
                      <span>✓ {val}</span>
                      <button
                        type="button"
                        onClick={() => setValidations((prev) => prev.filter((_, i) => i !== idx))}
                        className="text-gray-500 hover:text-red-400"
                      >
                        ×
                      </button>
                    </li>
                  ))}
                  {validations.length === 0 && (
                    <li className="text-gray-500">Validations will be inferred from your brief.</li>
                  )}
                </ul>
                <div className="flex gap-1.5 pt-1">
                  <input
                    value={newValidation}
                    onChange={(e) => setNewValidation(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && newValidation.trim()) {
                        e.preventDefault();
                        setValidations((prev) => [...prev, newValidation.trim()]);
                        setNewValidation('');
                      }
                    }}
                    placeholder="Add an assertion..."
                    className="flex-1 rounded border border-gray-700 bg-gray-900 px-2.5 py-1 text-xs text-gray-100"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (newValidation.trim()) {
                        setValidations((prev) => [...prev, newValidation.trim()]);
                        setNewValidation('');
                      }
                    }}
                    className="rounded border border-gray-700 px-2.5 py-1 text-xs text-gray-300 hover:bg-gray-800"
                  >
                    + Add
                  </button>
                </div>
              </div>
            </div>

            {/* Schedule Section */}
            <div className="rounded-lg border border-gray-800 bg-gray-950/60 p-4 space-y-3">
              <label className="flex items-center gap-2 text-sm font-medium text-gray-200">
                <input
                  type="checkbox"
                  checked={enableSchedule}
                  onChange={(e) => setEnableSchedule(e.target.checked)}
                />
                Run on an automatic schedule
              </label>

              {enableSchedule && (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div>
                    <label className="block text-xs text-gray-400">Plain-English Schedule</label>
                    <input
                      value={scheduleText}
                      onChange={(e) => {
                        setScheduleText(e.target.value);
                        setScheduleCron('');
                      }}
                      className="mt-1 block w-full rounded border border-gray-700 bg-gray-900 px-3 py-1.5 text-sm text-gray-100"
                      placeholder="e.g. every 15 minutes, weekdays at 9am, nightly"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-400">Cron Expression (auto-computed if blank)</label>
                    <input
                      value={scheduleCron}
                      onChange={(e) => setScheduleCron(e.target.value)}
                      className="mt-1 block w-full rounded border border-gray-700 bg-gray-900 px-3 py-1.5 font-mono text-sm text-gray-100"
                      placeholder="0 9 * * 1-5"
                    />
                  </div>
                  {nextRuns.length > 0 && (
                    <div className="md:col-span-2 text-xs text-gray-400">
                      Next runs:{' '}
                      <span className="font-mono text-gray-300">
                        {nextRuns.map((iso) => new Date(iso).toLocaleString()).join('  ·  ')}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>

            <TestDataSettings
              testDataEnabled={testDataEnabled}
              onTestDataChange={setTestDataEnabled}
              paymentTestMode={paymentTestMode}
              onPaymentTestModeChange={setPaymentTestMode}
            />

            {/* Notification Channels Section */}
            <div className="rounded-lg border border-gray-800 bg-gray-950/60 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium text-gray-200">
                  Notification &amp; Report Channels
                </span>
                <div className="flex items-center gap-2">
                  <select
                    value={notifyOn}
                    onChange={(e) => setNotifyOn(e.target.value as 'failure' | 'always' | 'success')}
                    className="rounded border border-gray-700 bg-gray-900 px-2.5 py-1 text-xs text-gray-200"
                  >
                    <option value="failure">Notify on Failure</option>
                    <option value="always">Notify Always (Full Reports)</option>
                    <option value="success">Notify on Success</option>
                  </select>
                  <Link href="/integrations" className="text-xs text-blue-400 hover:text-blue-300">
                    Manage Channels →
                  </Link>
                </div>
              </div>

              {unconfiguredTypes.length > 0 && (
                <div className="rounded border border-amber-800/60 bg-amber-950/30 px-3 py-2 text-xs text-amber-200">
                  Your description mentioned <strong>{unconfiguredTypes.join(', ')}</strong>, which isn&apos;t configured yet.{' '}
                  <Link href="/integrations" className="underline">
                    Connect it in Integrations
                  </Link>{' '}
                  so Qualyx can deliver alerts there.
                </div>
              )}

              {integrations.length === 0 ? (
                <p className="text-xs text-gray-500">
                  No notification channels connected yet. Configure Slack, Teams, Telegram, Email, or SMS in{' '}
                  <Link href="/integrations" className="text-blue-400 underline">
                    Integrations
                  </Link>
                  .
                </p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {integrations.map((ch) => {
                    const active = selectedChannelIds.includes(ch.id);
                    return (
                      <button
                        key={ch.id}
                        type="button"
                        onClick={() => toggleChannel(ch.id)}
                        className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                          active
                            ? 'border-blue-500 bg-blue-900/50 text-blue-200'
                            : 'border-gray-700 bg-gray-900 text-gray-400 hover:text-gray-200'
                        }`}
                      >
                        {active ? '✓ ' : ''}
                        [{ch.type.toUpperCase()}] {ch.name}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Power-User YAML Collapse */}
      <details
        className="rounded-md border border-gray-800 bg-gray-950/50"
        open={advancedOpen}
        onToggle={(e) => setAdvancedOpen((e.target as HTMLDetailsElement).open)}
      >
        <summary className="cursor-pointer select-none px-3 py-2 text-sm text-gray-400 hover:text-gray-200">
          Advanced: edit raw YAML
        </summary>
        <div className="border-t border-gray-800 p-3 space-y-3">
          <div>
            <label className="block text-xs font-medium text-gray-300">Scenario Name</label>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-900 px-3 py-2 text-sm text-gray-100"
              placeholder="My YAML Scenario"
            />
          </div>
          <textarea
            value={yaml}
            onChange={(e) => setYaml(e.target.value)}
            rows={20}
            className="block w-full rounded-md border border-gray-700 bg-gray-900 px-3 py-2 font-mono text-xs text-gray-100"
            spellCheck={false}
          />
        </div>
      </details>

      {/* Action Buttons */}
      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          onClick={() => submitFlow(true)}
          disabled={saving}
          className="rounded-md bg-emerald-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
        >
          {saving ? 'Building...' : 'Create & Run Now'}
        </button>
        <button
          type="button"
          onClick={() => submitFlow(false)}
          disabled={saving}
          className="rounded-md bg-blue-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50"
        >
          {saving ? 'Saving...' : 'Save Flow'}
        </button>
        <button
          type="button"
          onClick={() => router.back()}
          className="rounded-md border border-gray-700 px-4 py-2.5 text-sm font-medium text-gray-300 hover:bg-gray-800"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
