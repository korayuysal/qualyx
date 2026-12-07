'use client';

import { useState } from 'react';

type ChannelType = 'slack' | 'teams' | 'telegram' | 'email' | 'sms' | 'webhook' | 'mailosaur';

// Test tools, not places that receive run reports.
const isTestTool = (type: ChannelType) => type === 'mailosaur';
type NotifyPolicy = 'failure' | 'always' | 'success';

interface IntegrationItem {
  id: string;
  type: ChannelType;
  name: string;
  enabled: boolean;
  isDefault: boolean;
  notifyOn: NotifyPolicy;
  configPreview: Record<string, unknown>;
  lastTestedAt: string | null;
  lastTestStatus: 'ok' | 'error' | null;
  lastTestError: string | null;
  updatedAt: string;
}

const CHANNEL_CATALOG: Array<{
  type: ChannelType;
  label: string;
  badge: string;
  description: string;
  accent: string;
}> = [
  {
    type: 'slack',
    label: 'Slack',
    badge: 'SLK',
    description: 'Rich Block Kit reports, failure alerts, and deep links to run reports.',
    accent: 'border-purple-800/60 bg-purple-950/20 text-purple-300',
  },
  {
    type: 'teams',
    label: 'Microsoft Teams',
    badge: 'MST',
    description: 'Adaptive Card summaries with pass/fail gauges and report actions.',
    accent: 'border-indigo-800/60 bg-indigo-950/20 text-indigo-300',
  },
  {
    type: 'telegram',
    label: 'Telegram',
    badge: 'TG',
    description: 'Instant Bot API messages to personal chats, QA groups, or forum topics.',
    accent: 'border-sky-800/60 bg-sky-950/20 text-sky-300',
  },
  {
    type: 'email',
    label: 'Email (SMTP)',
    badge: 'MAIL',
    description: 'Styled HTML executive QA reports delivered via any SMTP server.',
    accent: 'border-emerald-800/60 bg-emerald-950/20 text-emerald-300',
  },
  {
    type: 'sms',
    label: 'SMS Alerts',
    badge: 'SMS',
    description: 'On-call SMS via Twilio or custom SMS webhook for critical failures.',
    accent: 'border-amber-800/60 bg-amber-950/20 text-amber-300',
  },
  {
    type: 'webhook',
    label: 'Signed Webhook',
    badge: 'HOOK',
    description: 'HMAC-SHA256 signed JSON callbacks for Workspace OS, CI/CD, or custom apps.',
    accent: 'border-gray-700 bg-gray-900/50 text-gray-300',
  },
  {
    type: 'mailosaur',
    label: 'Mailosaur Test Inbox',
    badge: 'MSR',
    description: 'Lets test runs read the emails and SMS your app sends: sign-up links, one-time codes, order confirmations.',
    accent: 'border-rose-800/60 bg-rose-950/20 text-rose-300',
  },
];

export function IntegrationsClient({
  initialIntegrations,
  appUrl,
}: {
  initialIntegrations: IntegrationItem[];
  appUrl: string;
}) {
  const [items, setItems] = useState<IntegrationItem[]>(initialIntegrations);
  const [selectedType, setSelectedType] = useState<ChannelType | null>(null);
  const [name, setName] = useState('');
  const [notifyOn, setNotifyOn] = useState<NotifyPolicy>('failure');
  const [isDefault, setIsDefault] = useState(true);
  const [formConfig, setFormConfig] = useState<Record<string, string | boolean>>({});
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  function openAddModal(type: ChannelType) {
    setSelectedType(type);
    const meta = CHANNEL_CATALOG.find((c) => c.type === type);
    setName(isTestTool(type) ? (meta?.label ?? type) : `${meta?.label ?? type} Notifications`);
    setNotifyOn('failure');
    setIsDefault(!isTestTool(type));
    setBanner(null);
    if (type === 'email') {
      setFormConfig({ provider: 'smtp', smtp_port: '587', smtp_secure: false, subject_prefix: '[Qualyx]' });
    } else if (type === 'sms') {
      setFormConfig({ provider: 'twilio' });
    } else {
      setFormConfig({});
    }
  }

  function setField(key: string, value: string | boolean) {
    setFormConfig((prev) => ({ ...prev, [key]: value }));
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedType) return;
    setSaving(true);
    setBanner(null);

    const res = await fetch('/api/integrations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: selectedType,
        name,
        enabled: true,
        isDefault,
        notifyOn,
        config: formConfig,
      }),
    });

    const data = await res.json();
    if (!res.ok) {
      setBanner({ kind: 'error', text: data.error || 'Failed to save integration' });
      setSaving(false);
      return;
    }

    setItems((prev) => [data, ...prev]);
    setSelectedType(null);
    setBanner({ kind: 'ok', text: `Connected "${data.name}". Click "Send Test" to verify delivery.` });
    setSaving(false);
  }

  async function handleToggle(item: IntegrationItem, field: 'enabled' | 'isDefault') {
    const res = await fetch(`/api/integrations/${item.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [field]: !item[field] }),
    });
    if (res.ok) {
      const updated = await res.json();
      setItems((prev) => prev.map((it) => (it.id === item.id ? { ...it, ...updated } : it)));
    }
  }

  async function handlePolicyChange(item: IntegrationItem, nextPolicy: NotifyPolicy) {
    const res = await fetch(`/api/integrations/${item.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notifyOn: nextPolicy }),
    });
    if (res.ok) {
      const updated = await res.json();
      setItems((prev) => prev.map((it) => (it.id === item.id ? { ...it, ...updated } : it)));
    }
  }

  async function handleTest(item: IntegrationItem) {
    setTestingId(item.id);
    setBanner(null);
    const res = await fetch(`/api/integrations/${item.id}/test`, { method: 'POST' });
    const data = await res.json();
    setItems((prev) =>
      prev.map((it) =>
        it.id === item.id
          ? {
              ...it,
              lastTestedAt: data.testedAt ?? new Date().toISOString(),
              lastTestStatus: data.ok ? 'ok' : 'error',
              lastTestError: data.error ?? null,
            }
          : it,
      ),
    );
    setBanner(
      data.ok
        ? {
            kind: 'ok',
            text: isTestTool(item.type)
              ? `"${item.name}" is connected.`
              : `Test notification delivered to "${item.name}"!`,
          }
        : { kind: 'error', text: `Test failed for "${item.name}": ${data.error || 'Unknown error'}` },
    );
    setTestingId(null);
  }

  async function handleDelete(item: IntegrationItem) {
    if (!confirm(`Remove integration "${item.name}"?`)) return;
    const res = await fetch(`/api/integrations/${item.id}`, { method: 'DELETE' });
    if (res.ok) {
      setItems((prev) => prev.filter((it) => it.id !== item.id));
      setBanner({ kind: 'ok', text: `Removed "${item.name}".` });
    }
  }

  function copySnippet(key: string, text: string) {
    navigator.clipboard?.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1800);
  }

  const mcpSnippet = JSON.stringify(
    {
      mcpServers: {
        qualyx: {
          url: `${appUrl}/api/v1/mcp`,
          headers: { Authorization: 'Bearer <your workspace API key>' },
        },
      },
    },
    null,
    2,
  );

  const flowCurlSnippet = `curl -X POST ${appUrl}/api/v1/qa/flows \\
  -H "Authorization: Bearer <your workspace API key>" \\
  -H "Content-Type: application/json" \\
  -d '{
    "brief": "Test https://myapp.com every weekday at 9am: sign in, verify dashboard loads with zero console errors, and alert Slack and Telegram if it fails",
    "run_now": true
  }'`;

  return (
    <div className="space-y-8">
      <div className="flex items-start justify-between">
        <div>
          <h1 className="text-2xl font-bold">Integrations &amp; Channels</h1>
          <p className="mt-1 text-sm text-gray-400">
            Configure Slack, Microsoft Teams, Telegram, Email, SMS, and Webhooks once — then route any human or AI test flow directly to them.
          </p>
        </div>
      </div>

      {banner && (
        <div
          className={`rounded-md border px-4 py-3 text-sm ${
            banner.kind === 'ok'
              ? 'border-green-800 bg-green-900/40 text-green-200'
              : 'border-red-800 bg-red-900/40 text-red-200'
          }`}
        >
          {banner.text}
        </div>
      )}

      {/* Channel Catalog */}
      <div>
        <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-gray-400">
          Add Notification Channel
        </h2>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          {CHANNEL_CATALOG.map((ch) => (
            <button
              key={ch.type}
              type="button"
              onClick={() => openAddModal(ch.type)}
              className="flex flex-col justify-between rounded-lg border border-gray-800 bg-gray-900/60 p-4 text-left transition-colors hover:border-blue-600/70 hover:bg-gray-900"
            >
              <div>
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-gray-100">{ch.label}</span>
                  <span className={`rounded border px-1.5 py-0.5 font-mono text-[11px] ${ch.accent}`}>
                    {ch.badge}
                  </span>
                </div>
                <p className="mt-2 text-xs text-gray-400">{ch.description}</p>
              </div>
              <span className="mt-3 text-xs font-medium text-blue-400">+ Configure {ch.label}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Add Channel Drawer / Form */}
      {selectedType && (
        <form
          onSubmit={handleCreate}
          className="space-y-4 rounded-xl border border-blue-800/70 bg-gray-900/90 p-5"
        >
          <div className="flex items-center justify-between">
            <h3 className="text-lg font-semibold">
              Configure {CHANNEL_CATALOG.find((c) => c.type === selectedType)?.label}
            </h3>
            <button
              type="button"
              onClick={() => setSelectedType(null)}
              className="text-sm text-gray-400 hover:text-gray-200"
            >
              Close
            </button>
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-gray-300">Display Name</label>
              <input
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                placeholder="e.g. #qa-alerts Slack"
              />
            </div>

            {selectedType && !isTestTool(selectedType) && (
            <div>
              <label className="block text-xs font-medium text-gray-300">When to Notify</label>
              <select
                value={notifyOn}
                onChange={(e) => setNotifyOn(e.target.value as NotifyPolicy)}
                className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
              >
                <option value="failure">On Failure Only (recommended)</option>
                <option value="always">Always (every completed run)</option>
                <option value="success">On Success Only</option>
              </select>
            </div>
            )}
          </div>

          {/* Type-specific fields */}
          {selectedType === 'slack' && (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="md:col-span-2">
                <label className="block text-xs font-medium text-gray-300">Slack Incoming Webhook URL</label>
                <input
                  required
                  type="url"
                  value={String(formConfig.webhook_url || '')}
                  onChange={(e) => setField('webhook_url', e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                  placeholder="https://hooks.slack.com/services/T000/B000/XXXX"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-300">Channel label (optional)</label>
                <input
                  value={String(formConfig.channel || '')}
                  onChange={(e) => setField('channel', e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                  placeholder="#qa-alerts"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-300">Mention Slack User IDs on failure (comma-separated)</label>
                <input
                  value={String(formConfig.mention_on_failure || '')}
                  onChange={(e) => setField('mention_on_failure', e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                  placeholder="U0123ABC, U0456DEF"
                />
              </div>
            </div>
          )}

          {selectedType === 'teams' && (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="md:col-span-2">
                <label className="block text-xs font-medium text-gray-300">Microsoft Teams Incoming Webhook URL</label>
                <input
                  required
                  type="url"
                  value={String(formConfig.webhook_url || '')}
                  onChange={(e) => setField('webhook_url', e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                  placeholder="https://outlook.office.com/webhook/..."
                />
              </div>
              <div className="md:col-span-2">
                <label className="block text-xs font-medium text-gray-300">Mention Emails on Failure (comma-separated, optional)</label>
                <input
                  value={String(formConfig.mention_on_failure || '')}
                  onChange={(e) => setField('mention_on_failure', e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                  placeholder="qa-lead@company.com"
                />
              </div>
            </div>
          )}

          {selectedType === 'telegram' && (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              <div>
                <label className="block text-xs font-medium text-gray-300">Bot Token (from @BotFather)</label>
                <input
                  required
                  type="password"
                  value={String(formConfig.bot_token || '')}
                  onChange={(e) => setField('bot_token', e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                  placeholder="123456789:AAH..."
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-300">Chat or Group ID</label>
                <input
                  required
                  value={String(formConfig.chat_id || '')}
                  onChange={(e) => setField('chat_id', e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                  placeholder="-1001234567890"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-300">Topic Thread ID (optional)</label>
                <input
                  value={String(formConfig.message_thread_id || '')}
                  onChange={(e) => setField('message_thread_id', e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                  placeholder="e.g. 42"
                />
              </div>
            </div>
          )}

          {selectedType === 'email' && (
            <div className="space-y-4">
              <div className="flex gap-4 text-xs">
                <label className="flex items-center gap-2 text-gray-300">
                  <input
                    type="radio"
                    checked={(formConfig.provider || 'smtp') === 'smtp'}
                    onChange={() => setField('provider', 'smtp')}
                  />
                  SMTP
                </label>
                <label className="flex items-center gap-2 text-gray-300">
                  <input
                    type="radio"
                    checked={formConfig.provider === 'cloudflare'}
                    onChange={() => setField('provider', 'cloudflare')}
                  />
                  Cloudflare Email Sending
                </label>
              </div>

              {formConfig.provider === 'cloudflare' ? (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                <div>
                  <label className="block text-xs font-medium text-gray-300">Cloudflare Account ID</label>
                  <input
                    required
                    value={String(formConfig.cf_account_id || '')}
                    onChange={(e) => setField('cf_account_id', e.target.value)}
                    className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                    placeholder="32-character account ID"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-300">API Token (Email Sending: Edit)</label>
                  <input
                    required
                    type="password"
                    value={String(formConfig.cf_api_token || '')}
                    onChange={(e) => setField('cf_api_token', e.target.value)}
                    className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-300">Subject Prefix</label>
                  <input
                    value={String(formConfig.subject_prefix || '[Qualyx]')}
                    onChange={(e) => setField('subject_prefix', e.target.value)}
                    className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-300">From Email (domain set up in Cloudflare)</label>
                  <input
                    required
                    type="email"
                    value={String(formConfig.from || '')}
                    onChange={(e) => setField('from', e.target.value)}
                    className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                    placeholder="qa@yourdomain.com"
                  />
                </div>
                <div className="md:col-span-2">
                  <label className="block text-xs font-medium text-gray-300">Recipient Emails (comma-separated)</label>
                  <input
                    required
                    value={String(formConfig.to || '')}
                    onChange={(e) => setField('to', e.target.value)}
                    className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                    placeholder="founder@yourdomain.com, qa-team@yourdomain.com"
                  />
                </div>
              </div>
              ) : (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              <div>
                <label className="block text-xs font-medium text-gray-300">SMTP Host</label>
                <input
                  required
                  value={String(formConfig.smtp_host || '')}
                  onChange={(e) => setField('smtp_host', e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                  placeholder="smtp.resend.com or smtp.gmail.com"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-300">SMTP Port</label>
                <input
                  required
                  type="number"
                  value={String(formConfig.smtp_port || '587')}
                  onChange={(e) => setField('smtp_port', e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-300">Subject Prefix</label>
                <input
                  value={String(formConfig.subject_prefix || '[Qualyx]')}
                  onChange={(e) => setField('subject_prefix', e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-300">SMTP Username</label>
                <input
                  required
                  value={String(formConfig.smtp_user || '')}
                  onChange={(e) => setField('smtp_user', e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-300">SMTP Password / API Key</label>
                <input
                  required
                  type="password"
                  value={String(formConfig.smtp_pass || '')}
                  onChange={(e) => setField('smtp_pass', e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-300">From Email</label>
                <input
                  required
                  type="email"
                  value={String(formConfig.from || '')}
                  onChange={(e) => setField('from', e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                  placeholder="qa@yourdomain.com"
                />
              </div>
              <div className="md:col-span-3">
                <label className="block text-xs font-medium text-gray-300">Recipient Emails (comma-separated)</label>
                <input
                  required
                  value={String(formConfig.to || '')}
                  onChange={(e) => setField('to', e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                  placeholder="founder@yourdomain.com, qa-team@yourdomain.com"
                />
              </div>
            </div>
              )}
            </div>
          )}

          {selectedType === 'sms' && (
            <div className="space-y-4">
              <div className="flex gap-4 text-xs">
                <label className="flex items-center gap-2 text-gray-300">
                  <input
                    type="radio"
                    checked={(formConfig.provider || 'twilio') === 'twilio'}
                    onChange={() => setField('provider', 'twilio')}
                  />
                  Twilio REST API
                </label>
                <label className="flex items-center gap-2 text-gray-300">
                  <input
                    type="radio"
                    checked={formConfig.provider === 'webhook'}
                    onChange={() => setField('provider', 'webhook')}
                  />
                  Custom SMS Webhook Gateway
                </label>
              </div>

              {(formConfig.provider || 'twilio') === 'twilio' ? (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  <div>
                    <label className="block text-xs font-medium text-gray-300">Twilio Account SID</label>
                    <input
                      required
                      value={String(formConfig.account_sid || '')}
                      onChange={(e) => setField('account_sid', e.target.value)}
                      className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                      placeholder="ACxxxxxxxxxxxx"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-300">Twilio Auth Token</label>
                    <input
                      required
                      type="password"
                      value={String(formConfig.auth_token || '')}
                      onChange={(e) => setField('auth_token', e.target.value)}
                      className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-300">From Phone Number</label>
                    <input
                      required
                      value={String(formConfig.from || '')}
                      onChange={(e) => setField('from', e.target.value)}
                      className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                      placeholder="+15551234567"
                    />
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <div>
                    <label className="block text-xs font-medium text-gray-300">SMS Gateway Webhook URL</label>
                    <input
                      required
                      type="url"
                      value={String(formConfig.webhook_url || '')}
                      onChange={(e) => setField('webhook_url', e.target.value)}
                      className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                      placeholder="https://sms-gateway.example.com/send"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-gray-300">Bearer Token (optional)</label>
                    <input
                      type="password"
                      value={String(formConfig.auth_token || '')}
                      onChange={(e) => setField('auth_token', e.target.value)}
                      className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                    />
                  </div>
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-gray-300">Recipient Phone Numbers (E.164, comma-separated)</label>
                <input
                  required
                  value={String(formConfig.to || '')}
                  onChange={(e) => setField('to', e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                  placeholder="+420777123456, +15559876543"
                />
              </div>
            </div>
          )}

          {selectedType === 'webhook' && (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-gray-300">Webhook Endpoint URL</label>
                <input
                  required
                  type="url"
                  value={String(formConfig.url || '')}
                  onChange={(e) => setField('url', e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                  placeholder="https://workspace.korayuysal.com/api/v1/webhooks/qualyx"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-300">HMAC-SHA256 Secret (optional)</label>
                <input
                  type="password"
                  value={String(formConfig.secret || '')}
                  onChange={(e) => setField('secret', e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                />
              </div>
            </div>
          )}

          {selectedType === 'mailosaur' && (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-gray-300">API Key</label>
                <input
                  required
                  type="password"
                  value={String(formConfig.api_key || '')}
                  onChange={(e) => setField('api_key', e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-300">Server ID</label>
                <input
                  required
                  value={String(formConfig.server_id || '')}
                  onChange={(e) => setField('server_id', e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100"
                  placeholder="abcd1234"
                />
              </div>
              <p className="text-xs text-gray-400 md:col-span-2">
                Runs with test data on use addresses like name.x1@
                {String(formConfig.server_id || '<server>')}.mailosaur.net, so the app&apos;s emails land in this inbox.
                Only runs with test data on, or with a step about email or SMS, get access to this inbox. If several
                inboxes are enabled, the newest is used.
              </p>
            </div>
          )}

          {selectedType && !isTestTool(selectedType) && (
          <label className="flex items-center gap-2 text-sm text-gray-300">
            <input
              type="checkbox"
              checked={isDefault}
              onChange={(e) => setIsDefault(e.target.checked)}
              className="rounded border-gray-700 bg-gray-950"
            />
            Default channel (automatically notify on all runs unless a scenario overrides channels)
          </label>
          )}

          <div className="flex gap-3 pt-1">
            <button
              type="submit"
              disabled={saving}
              className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50"
            >
              {saving ? 'Encrypting & Saving...' : 'Save Integration'}
            </button>
            <button
              type="button"
              onClick={() => setSelectedType(null)}
              className="rounded-md border border-gray-700 px-4 py-2 text-sm text-gray-300 hover:bg-gray-800"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {/* Configured Channels */}
      <div>
        <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-gray-400">
          Configured Channels ({items.length})
        </h2>

        {items.length === 0 ? (
          <div className="rounded-lg border border-gray-800 bg-gray-900/40 p-8 text-center">
            <p className="text-gray-300">No notification channels configured yet</p>
            <p className="mt-1 text-xs text-gray-500">
              Select Slack, Teams, Telegram, Email, SMS, or Webhook above to start receiving automated QA reports.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {items.map((item) => {
              const meta = CHANNEL_CATALOG.find((c) => c.type === item.type);
              return (
                <div
                  key={item.id}
                  className="flex flex-col gap-3 rounded-lg border border-gray-800 bg-gray-900/50 p-4 md:flex-row md:items-center md:justify-between"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`rounded border px-1.5 py-0.5 font-mono text-[11px] ${meta?.accent || ''}`}>
                        {meta?.badge || item.type.toUpperCase()}
                      </span>
                      <span className="font-semibold text-gray-100">{item.name}</span>
                      {item.isDefault && (
                        <span className="rounded-full bg-blue-900/40 px-2 py-0.5 text-[11px] text-blue-300">
                          Default
                        </span>
                      )}
                      {!item.enabled && (
                        <span className="rounded-full bg-gray-800 px-2 py-0.5 text-[11px] text-gray-400">
                          Paused
                        </span>
                      )}
                      {item.lastTestStatus === 'ok' && (
                        <span className="rounded-full bg-green-900/40 px-2 py-0.5 text-[11px] text-green-300">
                          Verified
                        </span>
                      )}
                      {item.lastTestStatus === 'error' && (
                        <span
                          className="rounded-full bg-red-900/40 px-2 py-0.5 text-[11px] text-red-300"
                          title={item.lastTestError || ''}
                        >
                          Test Failed
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-3 font-mono text-xs text-gray-400">
                      {Object.entries(item.configPreview || {})
                        .filter(([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0))
                        .map(([k, v]) => (
                          <span key={k}>
                            {k}: {Array.isArray(v) ? v.join(', ') : String(v)}
                          </span>
                        ))}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {!isTestTool(item.type) && (
                    <>
                    <select
                      aria-label={`Trigger policy for ${item.name}`}
                      value={item.notifyOn}
                      onChange={(e) => handlePolicyChange(item, e.target.value as NotifyPolicy)}
                      className="rounded border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-200"
                    >
                      <option value="failure">On Failure</option>
                      <option value="always">Always</option>
                      <option value="success">On Success</option>
                    </select>
                    <button
                      type="button"
                      onClick={() => handleToggle(item, 'isDefault')}
                      className={`rounded border px-2.5 py-1 text-xs ${
                        item.isDefault
                          ? 'border-blue-700 bg-blue-900/30 text-blue-300'
                          : 'border-gray-700 text-gray-400 hover:bg-gray-800'
                      }`}
                    >
                      {item.isDefault ? 'Default: ON' : 'Default: OFF'}
                    </button>
                    </>
                    )}
                    <button
                      type="button"
                      onClick={() => handleToggle(item, 'enabled')}
                      className="rounded border border-gray-700 px-2.5 py-1 text-xs text-gray-300 hover:bg-gray-800"
                    >
                      {item.enabled ? 'Disable' : 'Enable'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleTest(item)}
                      disabled={testingId === item.id}
                      className="rounded bg-emerald-700/80 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-600 disabled:opacity-50"
                    >
                      {testingId === item.id
                        ? isTestTool(item.type) ? 'Checking...' : 'Sending...'
                        : isTestTool(item.type) ? 'Check Connection' : 'Send Test'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDelete(item)}
                      className="rounded border border-red-900/70 px-2.5 py-1 text-xs text-red-400 hover:bg-red-950/50"
                    >
                      Delete
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* AI Agents & MCP Connect Section */}
      <div className="rounded-xl border border-gray-800 bg-gray-900/40 p-5 space-y-4">
        <div>
          <h2 className="text-lg font-semibold">AI Agents &amp; MCP Integration</h2>
          <p className="mt-1 text-xs text-gray-400">
            Let Claude Code, Cursor, Workspace OS, or CI agents create tests from plain English, attach schedules, route notifications, and read structured reports automatically.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-gray-300">MCP Server Config (Streamable HTTP)</span>
              <button
                type="button"
                onClick={() => copySnippet('mcp', mcpSnippet)}
                className="text-xs text-blue-400 hover:text-blue-300"
              >
                {copiedKey === 'mcp' ? 'Copied!' : 'Copy JSON'}
              </button>
            </div>
            <pre className="overflow-x-auto rounded-md border border-gray-800 bg-gray-950 p-3 font-mono text-xs text-gray-300">
              {mcpSnippet}
            </pre>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-gray-300">One-Shot Plain-English QA Flow API</span>
              <button
                type="button"
                onClick={() => copySnippet('curl', flowCurlSnippet)}
                className="text-xs text-blue-400 hover:text-blue-300"
              >
                {copiedKey === 'curl' ? 'Copied!' : 'Copy curl'}
              </button>
            </div>
            <pre className="overflow-x-auto rounded-md border border-gray-800 bg-gray-950 p-3 font-mono text-xs text-gray-300">
              {flowCurlSnippet}
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
}
