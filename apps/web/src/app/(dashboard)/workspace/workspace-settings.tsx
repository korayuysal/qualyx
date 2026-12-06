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
  roles: { role: string; description: string }[];
}) {
  const router = useRouter();
  const [error, setError] = useState('');
  const [inviteRole, setInviteRole] = useState('editor');
  const [newCode, setNewCode] = useState('');
  const [workspaceName, setWorkspaceName] = useState('');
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
