'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { JoinWorkspace } from '@/components/join-workspace';

interface Member {
  userId: string;
  name: string;
  email: string;
  role: string;
}
interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  role: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}
interface Invite {
  id: string;
  code: string;
  role: string;
  expiresAt: string | null;
}

const BUTTON = 'rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50';
const SELECT = 'rounded-md border border-gray-700 bg-gray-900 px-2 py-1 text-sm text-gray-100';

export function WorkspaceSettings(props: {
  canManage: boolean;
  canCreateWorkspace: boolean;
  currentUserId: string | null;
  members: Member[];
  invites: Invite[];
  apiKeys: ApiKey[];
  limits: { maxRunsPerDay: number; maxConcurrentRuns: number; monthlyBudgetUsd: number };
  usage: { runsLastDay: number; runningNow: number; spentThisMonthUsd: number };
  roles: { role: string; description: string }[];
}) {
  const router = useRouter();
  const [error, setError] = useState('');
  const [inviteRole, setInviteRole] = useState('editor');
  const [newCode, setNewCode] = useState('');
  const [workspaceName, setWorkspaceName] = useState('');
  const [keyName, setKeyName] = useState('');
  const [keyRole, setKeyRole] = useState('runner');
  const [keyDays, setKeyDays] = useState('365');
  const [newKey, setNewKey] = useState<{ name: string; key: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [limitForm, setLimitForm] = useState({
    max_runs_per_day: String(props.limits.maxRunsPerDay),
    max_concurrent_runs: String(props.limits.maxConcurrentRuns),
    monthly_budget_usd: String(props.limits.monthlyBudgetUsd),
  });
  const [busy, setBusy] = useState(false);

  async function call(url: string, method: string, body?: unknown) {
    setError('');
    const res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      setError(typeof data.error === 'string' ? data.error : 'Something went wrong');
      return null;
    }
    router.refresh();
    return data;
  }

  async function createInvite() {
    const data = await call('/api/workspaces/invites', 'POST', { role: inviteRole });
    if (data && typeof data.code === 'string') setNewCode(data.code);
  }

  async function createKey(e: React.FormEvent) {
    e.preventDefault();
    const data = await call('/api/workspaces/api-keys', 'POST', {
      name: keyName,
      role: keyRole,
      expires_in_days: keyDays === 'never' ? null : Number(keyDays),
    });
    if (data && typeof data.key === 'string') {
      setNewKey({ name: keyName, key: data.key });
      setCopied(false);
      setKeyName('');
    }
  }

  async function copyKey() {
    if (!newKey) return;
    try {
      await navigator.clipboard.writeText(newKey.key);
      setCopied(true);
    } catch {
      setError('Copy failed: select the key and copy it by hand');
    }
  }

  async function saveLimits(e: React.FormEvent) {
    e.preventDefault();
    await call('/api/workspaces/limits', 'PATCH', {
      max_runs_per_day: Number(limitForm.max_runs_per_day),
      max_concurrent_runs: Number(limitForm.max_concurrent_runs),
      monthly_budget_usd: Number(limitForm.monthly_budget_usd),
    });
  }

  async function createWorkspace(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const data = await call('/api/workspaces', 'POST', { name: workspaceName });
      if (data && typeof data.id === 'string') {
        setWorkspaceName('');
        await call('/api/workspaces/switch', 'POST', { workspaceId: data.id });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      {error && (
        <div role="alert" className="rounded-md border border-red-800 bg-red-900/50 px-4 py-3 text-sm text-red-200">
          {error}
        </div>
      )}

      <section className="rounded-lg border border-gray-800 p-4">
        <h2 className="text-lg font-semibold">Members</h2>
        <table className="mt-3 w-full text-sm">
          <tbody>
            {props.members.map((m) => (
              <tr key={m.userId} className="border-t border-gray-800" data-testid="member-row">
                <td className="py-2">
                  <div className="font-medium">{m.name}</div>
                  <div className="text-gray-400">{m.email}</div>
                </td>
                <td className="py-2 text-right">
                  {props.canManage ? (
                    <div className="flex justify-end gap-2">
                      <select
                        aria-label={`Role of ${m.email}`}
                        value={m.role}
                        onChange={(e) => call(`/api/workspaces/members/${m.userId}`, 'PATCH', { role: e.target.value })}
                        className={SELECT}
                      >
                        {props.roles.map((r) => (
                          <option key={r.role} value={r.role}>
                            {r.role}
                          </option>
                        ))}
                      </select>
                      {m.userId !== props.currentUserId && (
                        <button
                          onClick={() => call(`/api/workspaces/members/${m.userId}`, 'DELETE')}
                          className="rounded-md px-2 py-1 text-sm text-red-400 hover:bg-red-900/30"
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  ) : (
                    <span className="text-gray-300">{m.role}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs text-gray-400">
          {props.roles.map((r) => (
            <div key={r.role} className="contents">
              <dt className="font-medium text-gray-300">{r.role}</dt>
              <dd>{r.description}</dd>
            </div>
          ))}
        </dl>
      </section>

      {props.canManage && (
        <section className="rounded-lg border border-gray-800 p-4">
          <h2 className="text-lg font-semibold">Invites</h2>
          <p className="mt-1 text-sm text-gray-400">
            Each code works once, for 7 days. New people sign up at /register; people with an account join with the
            code below the workspace menu.
          </p>
          <div className="mt-3 flex items-center gap-2">
            <select aria-label="Invite role" value={inviteRole} onChange={(e) => setInviteRole(e.target.value)} className={SELECT}>
              {props.roles.map((r) => (
                <option key={r.role} value={r.role}>
                  {r.role}
                </option>
              ))}
            </select>
            <button onClick={createInvite} className={BUTTON}>
              Create invite
            </button>
          </div>
          {newCode && (
            <p className="mt-3 text-sm">
              New code: <code data-testid="new-invite-code" className="rounded bg-gray-900 px-2 py-1">{newCode}</code>
            </p>
          )}
          <ul className="mt-3 space-y-1 text-sm">
            {props.invites.map((i) => (
              <li key={i.id} className="flex items-center justify-between border-t border-gray-800 pt-1">
                <span>
                  <code>{i.code}</code> <span className="text-gray-400">as {i.role}</span>
                </span>
                <button
                  onClick={() => call(`/api/workspaces/invites/${i.id}`, 'DELETE')}
                  className="text-sm text-red-400 hover:text-red-300"
                >
                  Withdraw
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="rounded-lg border border-gray-800 p-4" data-testid="usage-limits">
        <h2 className="text-lg font-semibold">Usage and limits</h2>
        <p className="mt-1 text-sm text-gray-400">
          Every run uses paid AI time, so each workspace has limits. Over a limit, new runs are refused (the API answers
          429) until there is room again. A run is stopped after 60 minutes.
        </p>
        <dl className="mt-3 grid grid-cols-1 gap-3 text-sm sm:grid-cols-3">
          {[
            ['Runs in the last 24 hours', `${props.usage.runsLastDay} of ${props.limits.maxRunsPerDay}`],
            ['Running now', `${props.usage.runningNow} of ${props.limits.maxConcurrentRuns}`],
            ['Spent this month', `$${props.usage.spentThisMonthUsd.toFixed(2)} of $${props.limits.monthlyBudgetUsd.toFixed(2)}`],
          ].map(([label, value]) => (
            <div key={label} className="rounded-md border border-gray-800 p-3">
              <dt className="text-gray-400">{label}</dt>
              <dd className="mt-1 text-base font-medium tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
        {props.canCreateWorkspace && (
          <form onSubmit={saveLimits} className="mt-4 flex flex-wrap items-end gap-3 text-sm">
            {(
              [
                ['max_runs_per_day', 'Runs per 24 hours', '1'],
                ['max_concurrent_runs', 'Runs at once', '1'],
                ['monthly_budget_usd', 'Monthly budget (USD)', '0.01'],
              ] as const
            ).map(([field, label, step]) => (
              <label key={field} className="flex flex-col gap-1 text-gray-400">
                {label}
                <input
                  type="number"
                  min="0"
                  step={step}
                  required
                  value={limitForm[field]}
                  onChange={(e) => setLimitForm({ ...limitForm, [field]: e.target.value })}
                  className="w-36 rounded-md border border-gray-700 bg-gray-900 px-2 py-1 text-gray-100"
                />
              </label>
            ))}
            <button type="submit" className={BUTTON}>
              Save limits
            </button>
          </form>
        )}
      </section>

      {props.canManage && (
        <section className="rounded-lg border border-gray-800 p-4">
          <h2 className="text-lg font-semibold">API keys</h2>
          <p className="mt-1 text-sm text-gray-400">
            For CI, scripts and AI agents (REST API and MCP). A key works only in this workspace, with the role you
            give it. Send it as <code>Authorization: Bearer &lt;key&gt;</code>.
          </p>
          <form onSubmit={createKey} className="mt-3 flex flex-wrap items-center gap-2">
            <input
              aria-label="Key name"
              required
              maxLength={80}
              value={keyName}
              onChange={(e) => setKeyName(e.target.value)}
              placeholder="e.g. GitHub Actions"
              className="min-w-0 flex-1 rounded-md border border-gray-700 bg-gray-900 px-3 py-1.5 text-sm text-gray-100"
            />
            <select aria-label="Key role" value={keyRole} onChange={(e) => setKeyRole(e.target.value)} className={SELECT}>
              {props.roles.map((r) => (
                <option key={r.role} value={r.role}>
                  {r.role}
                </option>
              ))}
            </select>
            <select aria-label="Key expiry" value={keyDays} onChange={(e) => setKeyDays(e.target.value)} className={SELECT}>
              <option value="30">30 days</option>
              <option value="90">90 days</option>
              <option value="365">1 year</option>
              <option value="never">No expiry</option>
            </select>
            <button type="submit" className={BUTTON}>
              Create key
            </button>
          </form>
          {newKey && (
            <div className="mt-3 rounded-md border border-yellow-800 bg-yellow-900/30 p-3 text-sm" data-testid="new-api-key">
              <p className="text-yellow-200">
                Copy the key for <strong>{newKey.name}</strong> now. It is not shown again.
              </p>
              <div className="mt-2 flex items-center gap-2">
                <code className="min-w-0 flex-1 overflow-x-auto rounded bg-gray-900 px-2 py-1">{newKey.key}</code>
                <button type="button" onClick={copyKey} className={BUTTON}>
                  {copied ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>
          )}
          <table className="mt-3 w-full text-sm">
            <tbody>
              {props.apiKeys.length === 0 && (
                <tr>
                  <td className="py-2 text-gray-400">No keys yet.</td>
                </tr>
              )}
              {props.apiKeys.map((k) => (
                <tr key={k.id} className="border-t border-gray-800" data-testid="api-key-row">
                  <td className="py-2">
                    <div className="font-medium">{k.name}</div>
                    <div className="text-gray-400">
                      <code>{k.prefix}…</code> as {k.role}
                    </div>
                  </td>
                  <td className="py-2 text-gray-400">
                    <div>Last used: {k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleString() : 'never'}</div>
                    <div>Expires: {k.expiresAt ? new Date(k.expiresAt).toLocaleDateString() : 'never'}</div>
                  </td>
                  <td className="py-2 text-right">
                    <button
                      onClick={() => call(`/api/workspaces/api-keys/${k.id}`, 'DELETE')}
                      className="rounded-md px-2 py-1 text-sm text-red-400 hover:bg-red-900/30"
                    >
                      Revoke
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      <section className="rounded-lg border border-gray-800 p-4">
        <h2 className="text-lg font-semibold">Join another workspace</h2>
        <div className="mt-3">
          <JoinWorkspace compact />
        </div>
      </section>

      {props.canCreateWorkspace && (
        <section className="rounded-lg border border-gray-800 p-4">
          <h2 className="text-lg font-semibold">New workspace</h2>
          <form onSubmit={createWorkspace} className="mt-3 flex gap-2">
            <input
              aria-label="Workspace name"
              required
              maxLength={80}
              value={workspaceName}
              onChange={(e) => setWorkspaceName(e.target.value)}
              placeholder="e.g. Checkout team"
              className="block w-full rounded-md border border-gray-700 bg-gray-900 px-3 py-2 text-sm text-gray-100"
            />
            <button type="submit" disabled={busy} className={BUTTON}>
              Create
            </button>
          </form>
        </section>
      )}
    </div>
  );
}
