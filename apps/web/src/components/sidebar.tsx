'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { signOut } from 'next-auth/react';

const nav = [
  { name: 'Dashboard', href: '/', icon: '◉' },
  { name: 'Scenarios', href: '/scenarios', icon: '◧' },
  { name: 'Runs', href: '/runs', icon: '▶' },
  { name: 'Schedules', href: '/schedules', icon: '◷' },
  { name: 'Integrations', href: '/integrations', icon: '⚡' },
  { name: 'Monitoring', href: '/monitoring', icon: '◈' },
  { name: 'Workspace', href: '/workspace', icon: '◎' },
  { name: 'Audit log', href: '/audit', icon: '☰', adminOnly: true },
];

interface WorkspaceOption {
  id: string;
  name: string;
  role: string;
}

export function Sidebar({ current, workspaces }: { current: WorkspaceOption; workspaces: WorkspaceOption[] }) {
  const pathname = usePathname();
  const router = useRouter();

  async function switchTo(workspaceId: string) {
    const res = await fetch('/api/workspaces/switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId }),
    });
    if (res.ok) {
      // Ids in the current URL belong to the old workspace.
      router.push('/');
      router.refresh();
    }
  }

  return (
    <aside className="flex w-56 flex-col border-r border-gray-800 bg-gray-950">
      <div className="flex h-14 items-center gap-2 border-b border-gray-800 px-4">
        <span className="text-lg font-bold">Qualyx</span>
        <span className="rounded bg-blue-900/50 px-1.5 py-0.5 text-xs text-blue-300">
          QA
        </span>
      </div>

      <div className="border-b border-gray-800 px-3 py-3">
        <label htmlFor="workspace-switcher" className="block text-xs uppercase tracking-wide text-gray-500">
          Workspace
        </label>
        {workspaces.length > 1 ? (
          <select
            id="workspace-switcher"
            value={current.id}
            onChange={(e) => switchTo(e.target.value)}
            className="mt-1 w-full rounded-md border border-gray-700 bg-gray-900 px-2 py-1.5 text-sm text-gray-100"
          >
            {workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        ) : (
          <div id="workspace-switcher" className="mt-1 truncate text-sm font-medium text-gray-100">
            {current.name}
          </div>
        )}
        <div className="mt-1 text-xs text-gray-500" data-testid="workspace-role">
          Your role: {current.role}
        </div>
      </div>

      <nav className="flex-1 space-y-1 px-2 py-4">
        {nav.filter((item) => !item.adminOnly || current.role === 'admin').map((item) => {
          const active = pathname === item.href ||
            (item.href !== '/' && pathname.startsWith(item.href));
          return (
            <Link
              key={item.href}
              href={item.href}
              className={`flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors ${
                active
                  ? 'bg-gray-800 text-white'
                  : 'text-gray-400 hover:bg-gray-900 hover:text-gray-200'
              }`}
            >
              <span className="text-base">{item.icon}</span>
              {item.name}
            </Link>
          );
        })}
      </nav>

      <div className="border-t border-gray-800 p-4">
        <button
          onClick={() => signOut({ callbackUrl: '/login' })}
          className="w-full rounded-md px-3 py-2 text-left text-sm text-gray-400 hover:bg-gray-900 hover:text-gray-200"
        >
          Sign out
        </button>
      </div>
    </aside>
  );
}
