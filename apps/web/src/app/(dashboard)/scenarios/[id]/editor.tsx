'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { LocalTime } from '@/components/local-time';
import { TestDataSettings } from '../test-data-settings';

interface Scenario {
  id: string;
  name: string;
  description: string | null;
  prompt: string | null;
  url: string | null;
  yamlContent: string | null;
  severity: 'critical' | 'high' | 'medium' | 'low';
  stepsJson: string[] | null;
  validationsJson: string[] | null;
  notificationChannelIds: string[];
  notifyOn: 'failure' | 'always' | 'success';
  testDataEnabled: boolean;
  paymentTestMode: boolean;
  updatedAt: string;
}

interface Run {
  id: string;
  status: string;
  totalTests: number;
  passed: number;
  failed: number;
  duration: number | null;
  startedAt: string;
}

interface IntegrationOption {
  id: string;
  type: string;
  name: string;
  enabled: boolean;
}

interface LinkedSchedule {
  id: string;
  cronExpression: string;
  humanSchedule: string | null;
  enabled: boolean;
  nextRunAt: string | null;
}

export function ScenarioEditor({
  scenario,
  recentRuns,
  integrations,
  linkedSchedules,
}: {
  scenario: Scenario;
  recentRuns: Run[];
  integrations: IntegrationOption[];
  linkedSchedules: LinkedSchedule[];
}) {
  const router = useRouter();

  const [name, setName] = useState(scenario.name);
  const [description, setDescription] = useState(scenario.description || '');
  const [url, setUrl] = useState(scenario.url || '');
  const [prompt, setPrompt] = useState(scenario.prompt || '');
  const [yaml, setYaml] = useState(scenario.yamlContent || '');
  const [severity, setSeverity] = useState<'critical' | 'high' | 'medium' | 'low'>(scenario.severity || 'medium');
  const [steps, setSteps] = useState<string[]>(scenario.stepsJson || []);
  const [validations, setValidations] = useState<string[]>(scenario.validationsJson || []);
  const [selectedChannels, setSelectedChannels] = useState<string[]>(scenario.notificationChannelIds || []);
  const [notifyOn, setNotifyOn] = useState<'failure' | 'always' | 'success'>(scenario.notifyOn || 'failure');
  const [testDataEnabled, setTestDataEnabled] = useState(scenario.testDataEnabled);
  const [paymentTestMode, setPaymentTestMode] = useState(scenario.paymentTestMode);
  const [advancedOpen, setAdvancedOpen] = useState(scenario.prompt === null);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState('');

  function toggleChannel(id: string) {
    setSelectedChannels((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }

  async function handleSave() {
    setSaving(true);
    setMessage('');

    const body: Record<string, unknown> = {
      name,
      description,
      severity,
      stepsJson: steps.length > 0 ? steps : null,
      validationsJson: validations.length > 0 ? validations : null,
      notificationChannelIds: selectedChannels,
      notifyOn,
      testDataEnabled,
      paymentTestMode,
    };
    if (advancedOpen) {
      body.yamlContent = yaml;
    } else {
      body.url = url;
      body.prompt = prompt;
    }

    const res = await fetch(`/api/scenarios/${scenario.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (res.ok) {
      setMessage('Saved');
      router.refresh();
    } else {
      const data = await res.json();
      setMessage(`Error: ${data.error}`);
    }
    setSaving(false);
  }

  async function handleRun() {
    setRunning(true);
    setMessage('');

    const res = await fetch('/api/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenarioId: scenario.id }),
    });

    if (res.ok) {
      const { runId } = await res.json();
      setMessage('Run started');
      router.push(`/runs/${runId}`);
    } else {
      const data = await res.json();
      setMessage(`Error: ${data.error}`);
      setRunning(false);
    }
  }

  async function handleDelete() {
    if (!confirm('Are you sure you want to delete this scenario?')) return;

    const res = await fetch(`/api/scenarios/${scenario.id}`, {
      method: 'DELETE',
    });

    if (res.ok) {
      router.push('/scenarios');
    }
  }

  return (
    <>
      <div className="flex items-center justify-between">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-bold">{scenario.name}</h1>
            <span className="rounded bg-gray-800 px-2 py-0.5 text-xs uppercase text-gray-300">
              {severity}
            </span>
          </div>
          <p className="mt-1 text-sm text-gray-400">
            Last updated <LocalTime iso={scenario.updatedAt} />
          </p>
        </div>
        <div className="flex gap-2">
          <button
            onClick={handleRun}
            disabled={running}
            className="rounded-md bg-green-600 px-4 py-2 text-sm font-medium text-white hover:bg-green-500 disabled:opacity-50"
          >
            {running ? 'Starting...' : 'Run Now'}
          </button>
          <button
            onClick={handleSave}
            disabled={saving}
            className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50"
          >
            {saving ? 'Saving...' : 'Save'}
          </button>
          <button
            onClick={handleDelete}
            className="rounded-md border border-red-800 px-4 py-2 text-sm font-medium text-red-400 hover:bg-red-900/30"
          >
            Delete
          </button>
        </div>
      </div>

      {message && (
        <div className={`rounded-md px-4 py-2 text-sm ${
          message.startsWith('Error')
            ? 'bg-red-900/50 border border-red-800 text-red-200'
            : 'bg-green-900/50 border border-green-800 text-green-200'
        }`}>
          {message}
        </div>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            <div className="md:col-span-2">
              <label className="block text-sm font-medium text-gray-300">Name</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-900 px-3 py-2 text-sm text-gray-100"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-300">Severity</label>
              <select
                value={severity}
                onChange={(e) => setSeverity(e.target.value as 'critical' | 'high' | 'medium' | 'low')}
                className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-900 px-3 py-2 text-sm text-gray-100"
              >
                <option value="critical">Critical</option>
                <option value="high">High</option>
                <option value="medium">Medium</option>
                <option value="low">Low</option>
              </select>
            </div>
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-300">Description</label>
            <input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-900 px-3 py-2 text-sm text-gray-100"
            />
          </div>

          {!advancedOpen && (
            <>
              <div>
                <label className="block text-sm font-medium text-gray-300">Website</label>
                <input
                  type="url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-900 px-3 py-2 text-sm text-gray-100"
                  placeholder="https://app.example.com"
                />
              </div>

              {steps.length > 0 && (
                <div className="rounded-lg border border-gray-800 bg-gray-900/50 p-3 space-y-2">
                  <div className="text-xs font-semibold text-gray-300">Structured Steps</div>
                  {steps.map((s, i) => (
                    <div key={i} className="flex gap-2">
                      <input
                        value={s}
                        onChange={(e) => setSteps((prev) => prev.map((v, idx) => (idx === i ? e.target.value : v)))}
                        className="flex-1 rounded border border-gray-700 bg-gray-950 px-2.5 py-1 text-xs text-gray-200"
                      />
                      <button
                        type="button"
                        onClick={() => setSteps((prev) => prev.filter((_, idx) => idx !== i))}
                        className="text-xs text-gray-500 hover:text-red-400"
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {validations.length > 0 && (
                <div className="rounded-lg border border-gray-800 bg-gray-900/50 p-3 space-y-2">
                  <div className="text-xs font-semibold text-gray-300">Acceptance Validations</div>
                  {validations.map((val, i) => (
                    <div key={i} className="flex gap-2">
                      <input
                        value={val}
                        onChange={(e) =>
                          setValidations((prev) => prev.map((v, idx) => (idx === i ? e.target.value : v)))
                        }
                        className="flex-1 rounded border border-gray-700 bg-gray-950 px-2.5 py-1 text-xs text-emerald-200"
                      />
                      <button
                        type="button"
                        onClick={() => setValidations((prev) => prev.filter((_, idx) => idx !== i))}
                        className="text-xs text-gray-500 hover:text-red-400"
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div>
                <label className="block text-sm font-medium text-gray-300">
                  Full QA Brief / Prompt
                </label>
                <textarea
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  rows={8}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-900 px-3 py-2 text-sm text-gray-100"
                />
              </div>
            </>
          )}

          {!advancedOpen && (
            <TestDataSettings
              testDataEnabled={testDataEnabled}
              onTestDataChange={setTestDataEnabled}
              paymentTestMode={paymentTestMode}
              onPaymentTestModeChange={setPaymentTestMode}
            />
          )}

          {/* Notification Channels Binding */}
          <div className="rounded-lg border border-gray-800 bg-gray-900/50 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium text-gray-200">Notification Channels</span>
              <select
                value={notifyOn}
                onChange={(e) => setNotifyOn(e.target.value as 'failure' | 'always' | 'success')}
                className="rounded border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-200"
              >
                <option value="failure">On Failure</option>
                <option value="always">Always</option>
                <option value="success">On Success</option>
              </select>
            </div>
            {integrations.length === 0 ? (
              <p className="text-xs text-gray-500">
                No channels configured.{' '}
                <Link href="/integrations" className="text-blue-400 underline">
                  Add Slack, Teams, Telegram, Email, or SMS
                </Link>
              </p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {integrations.map((ch) => {
                  const active = selectedChannels.includes(ch.id);
                  return (
                    <button
                      key={ch.id}
                      type="button"
                      onClick={() => toggleChannel(ch.id)}
                      className={`rounded-full border px-3 py-1 text-xs ${
                        active
                          ? 'border-blue-500 bg-blue-900/50 text-blue-200'
                          : 'border-gray-700 bg-gray-950 text-gray-400 hover:text-gray-200'
                      }`}
                    >
                      {active ? '✓ ' : ''}[{ch.type.toUpperCase()}] {ch.name}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <details
            className="rounded-md border border-gray-800 bg-gray-950/50"
            open={advancedOpen}
            onToggle={(e) => setAdvancedOpen((e.target as HTMLDetailsElement).open)}
          >
            <summary className="cursor-pointer select-none px-3 py-2 text-sm text-gray-400 hover:text-gray-200">
              Advanced: edit as YAML
            </summary>
            <div className="border-t border-gray-800 p-3">
              <textarea
                value={yaml}
                onChange={(e) => setYaml(e.target.value)}
                rows={22}
                className="block w-full rounded-md border border-gray-700 bg-gray-900 px-3 py-2 font-mono text-xs text-gray-100"
                spellCheck={false}
              />
            </div>
          </details>
        </div>

        {/* Right Sidebar: Schedules & Recent Runs */}
        <div className="space-y-6">
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="font-medium text-gray-300">Schedules</h3>
              <Link href={`/schedules/new?scenarioId=${scenario.id}`} className="text-xs text-blue-400 hover:text-blue-300">
                + Add Schedule
              </Link>
            </div>
            {linkedSchedules.length === 0 ? (
              <p className="text-xs text-gray-500">Not scheduled yet</p>
            ) : (
              <div className="space-y-2">
                {linkedSchedules.map((s) => (
                  <div key={s.id} className="rounded-md border border-gray-800 bg-gray-900/40 p-3 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-gray-200">{s.humanSchedule || s.cronExpression}</span>
                      <span className={s.enabled ? 'text-green-400' : 'text-gray-500'}>
                        {s.enabled ? 'Active' : 'Paused'}
                      </span>
                    </div>
                    <div className="mt-1 font-mono text-gray-500">{s.cronExpression}</div>
                    {s.nextRunAt && (
                      <div className="mt-0.5 text-gray-400">
                        Next: <LocalTime iso={s.nextRunAt} />
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="space-y-3">
            <h3 className="font-medium text-gray-300">Recent Runs</h3>
            {recentRuns.length === 0 ? (
              <p className="text-sm text-gray-500">No runs yet</p>
            ) : (
              <div className="space-y-2">
                {recentRuns.map((run) => (
                  <Link
                    key={run.id}
                    href={`/runs/${run.id}`}
                    className="block rounded-md border border-gray-800 p-3 transition-colors hover:border-gray-700"
                  >
                    <div className="flex items-center justify-between">
                      <span className={`text-xs font-medium ${
                        run.status === 'running'
                          ? 'text-yellow-400'
                          : run.failed > 0
                          ? 'text-red-400'
                          : 'text-green-400'
                      }`}>
                        {run.status === 'running' ? 'RUNNING' : run.failed > 0 ? 'FAILED' : 'PASSED'}
                      </span>
                      <span className="text-xs text-gray-500">
                        {run.duration ? `${(run.duration / 1000).toFixed(1)}s` : '-'}
                      </span>
                    </div>
                    <div className="mt-1 text-xs text-gray-400">
                      {run.passed}/{run.totalTests} passed
                    </div>
                    <div className="mt-0.5 text-xs text-gray-500">
                      <LocalTime iso={run.startedAt} />
                    </div>
                  </Link>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
