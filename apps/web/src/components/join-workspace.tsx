'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

export function JoinWorkspace({ compact = false }: { compact?: boolean }) {
  const router = useRouter();
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function join(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    const res = await fetch('/api/workspaces/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inviteCode: code }),
    });
    setBusy(false);
    if (!res.ok) {
      setError(((await res.json().catch(() => ({}))) as { error?: string }).error ?? 'Could not join');
      return;
    }
    setCode('');
    router.push('/');
    router.refresh();
  }

  return (
    <form onSubmit={join} className={compact ? 'flex gap-2' : 'space-y-3'}>
      <input
        aria-label="Invite code"
        required
        value={code}
        onChange={(e) => setCode(e.target.value)}
        placeholder="Invite code"
        className="block w-full rounded-md border border-gray-700 bg-gray-900 px-3 py-2 text-sm text-gray-100 placeholder-gray-500 focus:border-blue-500 focus:outline-none"
      />
      <button
        type="submit"
        disabled={busy}
        className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50"
      >
        Join
      </button>
      {error && <p className="text-sm text-red-400">{error}</p>}
    </form>
  );
}
