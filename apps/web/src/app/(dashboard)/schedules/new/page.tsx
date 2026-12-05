'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { previewNextRuns, validateCron } from '@/lib/cron';

const CRON_EXAMPLES = [
  { label: 'Every 15 minutes', value: '*/15 * * * *' },
  { label: 'Every hour', value: '0 * * * *' },
  { label: 'Daily at 09:00', value: '0 9 * * *' },
  { label: 'Weekdays at 08:00', value: '0 8 * * 1-5' },
  { label: 'Nightly at 02:00', value: '0 2 * * *' },
];

type Scenario = { id: string; name: string };
type IntegrationOption = { id: string; type: string; name: string; enabled: boolean };

export default function NewSchedulePage() {
  const router = useRouter();
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [integrations, setIntegrations] = useState<IntegrationOption[]>([]);
  const [scenarioId, setScenarioId] = useState('');
  const [naturalText, setNaturalText] = useState('');
  const [cron, setCron] = useState('0 9 * * 1-5');
  const [humanLabel, setHumanLabel] = useState('Weekdays at 09:00');
  const [selectedChannels, setSelectedChannels] = useState<string[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const preselected = new URLSearchParams(window.location.search).get('scenarioId') || '';
    fetch('/api/scenarios')
      .then((r) => r.json())
      .then((data: Scenario[]) => {
        setScenarios(data);
        if (preselected && data.some((s) => s.id === preselected)) {
          setScenarioId(preselected);
        } else if (data.length > 0) {
          setScenarioId((current) => current || data[0].id);
        }
      })
      .catch(() => setError('Failed to load scenarios'));

    fetch('/api/integrations')
      .then((r) => (r.ok ? r.json() : []))
      .then((data: IntegrationOption[]) => setIntegrations(data))
      .catch(() => {});
  }, []);

  const preview = useMemo(() => {
    const check = validateCron(cron);
    if (!check.valid) return { ok: false as const, error: check.error };
    try {
      return { ok: true as const, runs: previewNextRuns(cron, 3) };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : 'Invalid' };
    }
  }, [cron]);

  async function applyNaturalSchedule() {
    if (!naturalText.trim()) return;
    setError('');
    const res = await fetch('/api/v1/qa/flows/compile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ brief: `Run test ${naturalText.trim()}` }),
    });
    if (res.ok) {
      const data = await res.json();
      if (data.flow?.schedule) {
        setCron(data.flow.schedule.cronExpression);
        setHumanLabel(data.flow.schedule.humanLabel);
      } else {
        setError(`Could not parse "${naturalText}". Try "every 15 minutes", "weekdays at 8:30am", or "every Monday at 10am".`);
      }
    }
  }

  function toggleChannel(id: string) {
    setSelectedChannels((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!scenarioId) {
      setError('Select a scenario');
      return;
    }
    if (!preview.ok) {
      setError(preview.error);
      return;
    }
    setSaving(true);
    setError('');

    const res = await fetch('/api/schedules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scenarioId,
        cronExpression: cron,
        humanSchedule: humanLabel || naturalText || cron,
        notificationChannelIds: selectedChannels,
        enabled,
      }),
    });

    if (!res.ok) {
      const data = await res.json();
      setError(data.error || 'Failed to create schedule');
      setSaving(false);
      return;
    }

    router.push('/schedules');
    router.refresh();
  }

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold">New Schedule</h1>
        <p className="mt-1 text-sm text-gray-400">
          Type a schedule in plain English or pick a cron preset, and optionally choose notification channels.
        </p>
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        {error && (
          <div className="rounded-md border border-red-800 bg-red-900/50 px-4 py-3 text-sm text-red-200">
            {error}
          </div>
        )}

        <div>
          <label className="block text-sm font-medium text-gray-300">Scenario</label>
          <select
            required
            value={scenarioId}
            onChange={(e) => setScenarioId(e.target.value)}
            className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-900 px-3 py-2 text-sm text-gray-100"
          >
            {scenarios.length === 0 && <option value="">No scenarios available</option>}
            {scenarios.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </div>

        {/* Plain-English schedule translator */}
        <div>
          <label className="block text-sm font-medium text-gray-300">
            Describe When to Run (Plain English)
          </label>
          <div className="mt-1 flex gap-2">
            <input
              value={naturalText}
              onChange={(e) => setNaturalText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  applyNaturalSchedule();
                }
              }}
              className="flex-1 rounded-md border border-gray-700 bg-gray-900 px-3 py-2 text-sm text-gray-100"
              placeholder="e.g. every weekday at 8:30am, every 15 minutes, every Monday at 10am"
            />
            <button
              type="button"
              onClick={applyNaturalSchedule}
              className="rounded-md border border-blue-700 bg-blue-900/40 px-3 py-2 text-xs font-medium text-blue-200 hover:bg-blue-900/70"
            >
              Translate
            </button>
          </div>
        </div>

        <div>
          <label className="block text-sm font-medium text-gray-300">Cron expression</label>
          <input
            required
            value={cron}
            onChange={(e) => {
              setCron(e.target.value);
              setHumanLabel(e.target.value);
            }}
            className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-900 px-3 py-2 font-mono text-sm text-gray-100"
            placeholder="0 9 * * *"
            spellCheck={false}
          />
          <div className="mt-2 flex flex-wrap gap-2">
            {CRON_EXAMPLES.map((ex) => (
              <button
                key={ex.value}
                type="button"
                onClick={() => {
                  setCron(ex.value);
                  setHumanLabel(ex.label);
                }}
                className="rounded border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800"
              >
                {ex.label}
              </button>
            ))}
          </div>
        </div>

        <div className="rounded-md border border-gray-800 bg-gray-900/50 p-4 text-sm">
          {preview.ok ? (
            <>
              <p className="font-medium text-gray-300">
                Schedule: <span className="text-blue-300">{humanLabel}</span> — Next 3 runs:
              </p>
              <ul className="mt-1 space-y-1 text-gray-400">
                {preview.runs.map((d, i) => (
                  <li key={i} className="font-mono text-xs">
                    {d.toLocaleString()}
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p className="text-red-300">Invalid cron: {preview.error}</p>
          )}
        </div>

        {integrations.length > 0 && (
          <div className="rounded-md border border-gray-800 bg-gray-900/50 p-4 space-y-2">
            <div className="text-xs font-medium text-gray-300">
              Additional Notification Channels for this Schedule (optional)
            </div>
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
          </div>
        )}

        <label className="flex items-center gap-2 text-sm text-gray-300">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
            className="rounded border-gray-700 bg-gray-900"
          />
          Enabled
        </label>

        <div className="flex gap-3">
          <button
            type="submit"
            disabled={saving || !preview.ok || !scenarioId}
            className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50"
          >
            {saving ? 'Creating...' : 'Create Schedule'}
          </button>
          <button
            type="button"
            onClick={() => router.back()}
            className="rounded-md border border-gray-700 px-4 py-2 text-sm font-medium text-gray-300 hover:bg-gray-800"
          >
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}
