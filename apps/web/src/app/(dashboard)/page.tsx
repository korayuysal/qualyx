import { db } from '@/lib/db';
import { schema } from '@qualyx/core';
import { and, desc, eq, sql } from 'drizzle-orm';
import Link from 'next/link';
import { LocalTime } from '@/components/local-time';
import { requirePageWorkspace } from '@/lib/workspace';

export const dynamic = 'force-dynamic';

export default async function DashboardPage() {
  const access = await requirePageWorkspace();
  const ws = access.workspace.id;
  const recentRuns = await db
    .select({
      id: schema.runs.id,
      status: schema.runs.status,
      totalTests: schema.runs.totalTests,
      passed: schema.runs.passed,
      failed: schema.runs.failed,
      duration: schema.runs.duration,
      triggeredBy: schema.runs.triggeredBy,
      startedAt: schema.runs.startedAt,
      scenarioName: schema.scenarios.name,
    })
    .from(schema.runs)
    .leftJoin(schema.scenarios, eq(schema.runs.scenarioId, schema.scenarios.id))
    .where(eq(schema.runs.workspaceId, ws))
    .orderBy(desc(schema.runs.startedAt))
    .limit(10);

  const [stats] = await db
    .select({
      totalRuns: sql<number>`count(*)`,
      totalPassed: sql<number>`coalesce(sum(case when ${schema.runs.status} = 'completed' and ${schema.runs.failed} = 0 then 1 else 0 end), 0)`,
      totalFailed: sql<number>`coalesce(sum(case when ${schema.runs.failed} > 0 or ${schema.runs.status} = 'failed' then 1 else 0 end), 0)`,
    })
    .from(schema.runs)
    .where(eq(schema.runs.workspaceId, ws));

  const [scenarioCount] = await db
    .select({ count: sql<number>`count(*)` })
    .from(schema.scenarios)
    .where(eq(schema.scenarios.workspaceId, ws));

  const [activeSchedules] = await db
    .select({ count: sql<number>`count(*)` })
    .from(schema.schedules)
    .where(and(eq(schema.schedules.workspaceId, ws), eq(schema.schedules.enabled, true)));

  const [activeChannels] = await db
    .select({ count: sql<number>`count(*)` })
    .from(schema.integrations)
    .where(and(eq(schema.integrations.workspaceId, ws), eq(schema.integrations.enabled, true)));

  const totalRunsNum = Number(stats?.totalRuns ?? 0);
  const totalPassedNum = Number(stats?.totalPassed ?? 0);
  const passRate = totalRunsNum > 0 ? Math.round((totalPassedNum / totalRunsNum) * 100) : 0;

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold">Qualyx QA Command Center</h1>
          <p className="mt-1 text-sm text-gray-400">
            Plain-English E2E QA flows, automated schedules, rich reports, and multi-channel alerting for humans &amp; AI agents
          </p>
        </div>
        <div className="flex gap-2">
          <Link
            href="/scenarios/new"
            className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500"
          >
            + New AI QA Flow
          </Link>
          <Link
            href="/integrations"
            className="rounded-md border border-gray-700 bg-gray-900 px-4 py-2 text-sm font-medium text-gray-200 hover:bg-gray-800"
          >
            Channels ({Number(activeChannels?.count ?? 0)})
          </Link>
        </div>
      </div>

      {/* KPIs */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-6">
        <StatCard label="Total Runs" value={totalRunsNum} />
        <StatCard label="Pass Rate" value={`${passRate}%`} color="green" />
        <StatCard label="Failed Runs" value={Number(stats?.totalFailed ?? 0)} color="red" />
        <StatCard label="QA Flows" value={Number(scenarioCount?.count ?? 0)} color="blue" />
        <StatCard label="Active Schedules" value={Number(activeSchedules?.count ?? 0)} color="blue" />
        <StatCard label="Alert Channels" value={Number(activeChannels?.count ?? 0)} color="green" />
      </div>

      {/* Recent Runs */}
      <div>
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">Recent Runs</h2>
          <Link href="/runs" className="text-sm text-blue-400 hover:text-blue-300">
            View all →
          </Link>
        </div>

        {recentRuns.length === 0 ? (
          <div className="mt-4 rounded-lg border border-gray-800 bg-gray-900/50 p-8 text-center">
            <p className="text-gray-300">No test runs yet</p>
            <p className="mt-1 text-sm text-gray-500">
              Describe what you want to test in plain English — Qualyx builds the flow, schedules it, and alerts your channels.
            </p>
            <Link
              href="/scenarios/new"
              className="mt-4 inline-block rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500"
            >
              Create First QA Flow
            </Link>
          </div>
        ) : (
          <div className="mt-4 overflow-hidden rounded-lg border border-gray-800">
            <table className="w-full text-sm">
              <thead className="bg-gray-900/50">
                <tr>
                  <th className="px-4 py-3 text-left font-medium text-gray-400">Status</th>
                  <th className="px-4 py-3 text-left font-medium text-gray-400">Scenario</th>
                  <th className="px-4 py-3 text-left font-medium text-gray-400">Passed / Failed</th>
                  <th className="px-4 py-3 text-left font-medium text-gray-400">Trigger</th>
                  <th className="px-4 py-3 text-left font-medium text-gray-400">Duration</th>
                  <th className="px-4 py-3 text-left font-medium text-gray-400">Started</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-800">
                {recentRuns.map((run) => (
                  <tr key={run.id} className="hover:bg-gray-900/30">
                    <td className="px-4 py-3">
                      <Link href={`/runs/${run.id}`}>
                        <StatusBadge status={run.status} failed={run.failed} />
                      </Link>
                    </td>
                    <td className="px-4 py-3 font-medium text-gray-100">
                      <Link href={`/runs/${run.id}`} className="hover:text-blue-400">
                        {run.scenarioName || 'Ad-hoc QA Run'}
                      </Link>
                    </td>
                    <td className="px-4 py-3">
                      <span className="text-green-400">{run.passed}</span>
                      {' / '}
                      <span className="text-red-400">{run.failed}</span>
                    </td>
                    <td className="px-4 py-3 capitalize text-gray-400">{run.triggeredBy}</td>
                    <td className="px-4 py-3 text-gray-400">
                      {run.duration ? `${(run.duration / 1000).toFixed(1)}s` : '-'}
                    </td>
                    <td className="px-4 py-3 text-gray-400">
                      <LocalTime iso={run.startedAt.toISOString()} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

function StatCard({ label, value, color }: { label: string; value: number | string; color?: string }) {
  const colorClass =
    color === 'green'
      ? 'text-green-400'
      : color === 'red'
      ? 'text-red-400'
      : color === 'blue'
      ? 'text-blue-400'
      : 'text-gray-100';

  return (
    <div className="rounded-lg border border-gray-800 bg-gray-900/50 p-4">
      <p className="text-xs text-gray-400">{label}</p>
      <p className={`mt-1 text-2xl font-bold ${colorClass}`}>{value}</p>
    </div>
  );
}

function StatusBadge({ status, failed }: { status: string; failed: number }) {
  if (status === 'running') {
    return <span className="rounded-full bg-yellow-900/50 px-2 py-0.5 text-xs text-yellow-300">Running</span>;
  }
  if (status === 'cancelled') {
    return <span className="rounded-full bg-gray-700/50 px-2 py-0.5 text-xs text-gray-300">Cancelled</span>;
  }
  if (failed > 0 || status === 'failed') {
    return <span className="rounded-full bg-red-900/50 px-2 py-0.5 text-xs text-red-300">Failed</span>;
  }
  return <span className="rounded-full bg-green-900/50 px-2 py-0.5 text-xs text-green-300">Passed</span>;
}
