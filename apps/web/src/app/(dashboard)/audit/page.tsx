import Link from 'next/link';
import { AUDIT_RETENTION_DAYS, roleAllows } from '@qualyx/core';
import { LocalTime } from '@/components/local-time';
import { requirePageWorkspace } from '@/lib/workspace';
import { parseAuditParams, queryAuditEvents } from '@/lib/audit-query';
import { describeAuditEvent } from '@/lib/audit-describe';

export const dynamic = 'force-dynamic';

const PAGE = 100;
const CATEGORIES = ['run', 'scenario', 'schedule', 'integration', 'member', 'invite', 'workspace', 'user'];

function targetHref(type: string | null, id: string | null): string | null {
  if (!id) return null;
  if (type === 'run') return `/runs/${id}`;
  if (type === 'scenario') return `/scenarios/${id}`;
  return null;
}

function actorLabel(e: { actorEmail: string | null; actorType: string; actorUserId: string | null }): string {
  if (e.actorEmail) return e.actorEmail;
  if (e.actorType === 'api_key') return 'API key';
  if (e.actorType === 'schedule') return 'Schedule';
  if (e.actorType === 'system') return 'Qualyx';
  return e.actorUserId ? 'Deleted user' : 'Unknown';
}

export default async function AuditPage({ searchParams }: { searchParams: Promise<Record<string, string | string[]>> }) {
  const access = await requirePageWorkspace();
  if (!roleAllows(access.role, 'manage')) {
    return <p className="text-sm text-gray-400">Only workspace admins can see the audit log.</p>;
  }

  const raw = await searchParams;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(raw)) if (typeof v === 'string' && v) params.set(k, v);
  const platform = params.get('scope') === 'platform' && access.isPlatformAdmin;
  if (!platform) params.delete('scope');
  const parsed = parseAuditParams(params);
  const events = parsed.ok
    ? await queryAuditEvents({ ...parsed.filter, limit: PAGE, workspaceId: platform ? null : access.workspace.id })
    : [];

  const exportParams = new URLSearchParams(params);
  exportParams.delete('before');
  exportParams.set('format', 'csv');
  const older = new URLSearchParams(params);
  if (events.length === PAGE) older.set('before', events[events.length - 1].id);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">Audit log</h1>
          <p className="mt-1 text-sm text-gray-400">
            {platform ? 'Sign-ins and account changes' : `Every change and run in ${access.workspace.name}`}, kept for{' '}
            {AUDIT_RETENTION_DAYS} days
          </p>
        </div>
        <a
          href={`/api/audit?${exportParams.toString()}`}
          className="rounded-md border border-gray-700 px-4 py-2 text-sm text-gray-200 hover:bg-gray-900"
        >
          Export CSV
        </a>
      </div>

      <form className="flex flex-wrap items-end gap-3 text-sm" method="get">
        {access.isPlatformAdmin && (
          <label className="flex flex-col gap-1 text-gray-400">
            Scope
            <select name="scope" defaultValue={platform ? 'platform' : ''} className="rounded-md border border-gray-700 bg-gray-900 px-2 py-1.5 text-gray-100">
              <option value="">This workspace</option>
              <option value="platform">Accounts (all workspaces)</option>
            </select>
          </label>
        )}
        <label className="flex flex-col gap-1 text-gray-400">
          What
          <select name="action" defaultValue={params.get('action') ?? ''} className="rounded-md border border-gray-700 bg-gray-900 px-2 py-1.5 text-gray-100">
            <option value="">Everything</option>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>{c[0].toUpperCase() + c.slice(1)}s</option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-gray-400">
          From
          <input type="date" name="from" defaultValue={params.get('from') ?? ''} className="rounded-md border border-gray-700 bg-gray-900 px-2 py-1 text-gray-100" />
        </label>
        <label className="flex flex-col gap-1 text-gray-400">
          To
          <input type="date" name="to" defaultValue={params.get('to') ?? ''} className="rounded-md border border-gray-700 bg-gray-900 px-2 py-1 text-gray-100" />
        </label>
        <button type="submit" className="rounded-md bg-blue-600 px-4 py-1.5 font-medium text-white hover:bg-blue-500">
          Filter
        </button>
      </form>

      {!parsed.ok ? (
        <p className="text-sm text-red-400">{parsed.error}</p>
      ) : events.length === 0 ? (
        <div className="rounded-lg border border-gray-800 bg-gray-900/50 p-8 text-center">
          <p className="text-gray-400">No events</p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-lg border border-gray-800">
          <table className="w-full text-sm" data-testid="audit-table">
            <thead className="bg-gray-900/50">
              <tr>
                <th className="px-4 py-3 text-left font-medium text-gray-400">When</th>
                <th className="px-4 py-3 text-left font-medium text-gray-400">Who</th>
                <th className="px-4 py-3 text-left font-medium text-gray-400">What</th>
                <th className="px-4 py-3 text-left font-medium text-gray-400">IP</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-800">
              {events.map((e) => {
                const href = targetHref(e.targetType, e.targetId);
                const text = describeAuditEvent(e.action, e.metadata);
                return (
                  <tr key={e.id} data-action={e.action}>
                    <td className="whitespace-nowrap px-4 py-3 text-gray-400">
                      <LocalTime iso={e.createdAt.toISOString()} />
                    </td>
                    <td className="px-4 py-3 text-gray-300">
                      {actorLabel(e)}
                    </td>
                    <td className="px-4 py-3 text-gray-100">
                      {href ? <Link href={href} className="hover:text-blue-400">{text}</Link> : text}
                    </td>
                    <td className="px-4 py-3 text-gray-500">{e.ip ?? ''}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {events.length === PAGE && (
        <Link href={`/audit?${older.toString()}`} className="text-sm text-blue-400 hover:underline">
          Older events →
        </Link>
      )}
    </div>
  );
}
