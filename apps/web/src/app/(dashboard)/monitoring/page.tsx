import { db } from '@/lib/db';
import { schema } from '@qualyx/core';
import { and, desc, eq, getTableColumns, gte, sql } from 'drizzle-orm';
import Link from 'next/link';
import { LocalTime } from '@/components/local-time';
import { requirePageWorkspace } from '@/lib/workspace';

export const dynamic = 'force-dynamic';

export default async function MonitoringPage() {
  const access = await requirePageWorkspace();
  const ws = access.workspace.id;
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  // Full 7-day SQL aggregation (uncapped — accurate even with 15-minute high-frequency schedules)
  const [summary7d] = await db
    .select({
      total: sql<number>`count(*)`,
      passed: sql<number>`coalesce(sum(case when ${schema.runs.status} = 'completed' and ${schema.runs.failed} = 0 then 1 else 0 end), 0)`,
      avgDurationMs: sql<number>`coalesce(avg(case when ${schema.runs.duration} > 0 then ${schema.runs.duration} else null end), 0)`,
    })
    .from(schema.runs)
    .where(and(eq(schema.runs.workspaceId, ws), gte(schema.runs.startedAt, sevenDaysAgo)));

  const reliabilityRows = await db
    .select({
      scenarioId: schema.runs.scenarioId,
      scenarioName: schema.scenarios.name,
      total: sql<number>`count(*)`,
      passed: sql<number>`coalesce(sum(case when ${schema.runs.status} = 'completed' and ${schema.runs.failed} = 0 then 1 else 0 end), 0)`,
      failed: sql<number>`coalesce(sum(case when ${schema.runs.status} = 'failed' or ${schema.runs.failed} > 0 then 1 else 0 end), 0)`,
      avgMs: sql<number>`coalesce(avg(case when ${schema.runs.duration} > 0 then ${schema.runs.duration} else null end), 0)`,
    })
    .from(schema.runs)
    .leftJoin(schema.scenarios, eq(schema.runs.scenarioId, schema.scenarios.id))
    .where(and(eq(schema.runs.workspaceId, ws), gte(schema.runs.startedAt, sevenDaysAgo)))
    .groupBy(schema.runs.scenarioId, schema.scenarios.name)
    .orderBy(desc(sql`count(*)`))
    .limit(50);

  const [runningNow] = await db
    .select({ count: sql<number>`count(*)` })
    .from(schema.runs)
    .where(and(eq(schema.runs.workspaceId, ws), eq(schema.runs.status, 'running')));

  const [enabledSchedules] = await db
    .select({ count: sql<number>`count(*)` })
    .from(schema.schedules)
    .where(and(eq(schema.schedules.workspaceId, ws), eq(schema.schedules.enabled, true)));

  const [deliverySummary7d] = await db
    .select({
      sent: sql<number>`coalesce(sum(case when ${schema.notificationDeliveries.status} = 'sent' then 1 else 0 end), 0)`,
      attempted: sql<number>`coalesce(sum(case when ${schema.notificationDeliveries.status} != 'skipped' then 1 else 0 end), 0)`,
    })
    .from(schema.notificationDeliveries)
    .innerJoin(schema.runs, eq(schema.notificationDeliveries.runId, schema.runs.id))
    .where(and(eq(schema.runs.workspaceId, ws), gte(schema.notificationDeliveries.deliveredAt, sevenDaysAgo)));

  const recentDeliveries = await db
    .select(getTableColumns(schema.notificationDeliveries))
    .from(schema.notificationDeliveries)
    .innerJoin(schema.runs, eq(schema.notificationDeliveries.runId, schema.runs.id))
    .where(eq(schema.runs.workspaceId, ws))
    .orderBy(desc(schema.notificationDeliveries.deliveredAt))
    .limit(20);

  const total7d = Number(summary7d?.total ?? 0);
  const passed7d = Number(summary7d?.passed ?? 0);
  const passRate7d = total7d > 0 ? Math.round((passed7d / total7d) * 100) : 0;
  const avgDurationMs = Number(summary7d?.avgDurationMs ?? 0);
  const avgDurationSec = avgDurationMs > 0 ? (avgDurationMs / 1000).toFixed(1) : '-';

  const sentDeliveries = Number(deliverySummary7d?.sent ?? 0);
  const attemptedDeliveries = Number(deliverySummary7d?.attempted ?? 0);
  const deliveryRate = attemptedDeliveries > 0 ? Math.round((sentDeliveries / attemptedDeliveries) * 100) : 100;

  return (
    <div className="space-y-8">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">Monitoring &amp; Reliability</h1>
          <p className="mt-1 text-sm text-gray-400">
            Live platform health, full 7-day SQL scenario reliability, and multi-channel notification delivery analytics
          </p>
        </div>
        <span className="inline-flex items-center gap-2 rounded-full border border-emerald-800 bg-emerald-950/40 px-3 py-1 text-xs font-medium text-emerald-300">
          <span className="h-2 w-2 rounded-full bg-emerald-400" />
          PostgreSQL &amp; Scheduler Online
        </span>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
        <div className="rounded-lg border border-gray-800 bg-gray-900/50 p-4">
          <div className="text-xs text-gray-400">7-Day Pass Rate</div>
          <div className="mt-1 text-2xl font-bold text-emerald-400">{passRate7d}%</div>
          <div className="mt-0.5 text-[11px] text-gray-500">{passed7d}/{total7d} runs passed</div>
        </div>
        <div className="rounded-lg border border-gray-800 bg-gray-900/50 p-4">
          <div className="text-xs text-gray-400">Running Right Now</div>
          <div className="mt-1 text-2xl font-bold text-yellow-300">{Number(runningNow?.count ?? 0)}</div>
          <div className="mt-0.5 text-[11px] text-gray-500">Active worker executions</div>
        </div>
        <div className="rounded-lg border border-gray-800 bg-gray-900/50 p-4">
          <div className="text-xs text-gray-400">Avg Run Duration</div>
          <div className="mt-1 text-2xl font-bold text-gray-100">{avgDurationSec === '-' ? '-' : `${avgDurationSec}s`}</div>
          <div className="mt-0.5 text-[11px] text-gray-500">All 7-day runs</div>
        </div>
        <div className="rounded-lg border border-gray-800 bg-gray-900/50 p-4">
          <div className="text-xs text-gray-400">Active Schedules</div>
          <div className="mt-1 text-2xl font-bold text-blue-400">{Number(enabledSchedules?.count ?? 0)}</div>
          <div className="mt-0.5 text-[11px] text-gray-500">Automated cron jobs</div>
        </div>
        <div className="rounded-lg border border-gray-800 bg-gray-900/50 p-4">
          <div className="text-xs text-gray-400">7-Day Alert Delivery</div>
          <div className="mt-1 text-2xl font-bold text-emerald-400">{deliveryRate}%</div>
          <div className="mt-0.5 text-[11px] text-gray-500">{sentDeliveries}/{attemptedDeliveries} sent</div>
        </div>
      </div>

      {/* Per-Scenario Reliability */}
      <div className="space-y-3">
        <h2 className="text-lg font-semibold">Scenario Reliability (Last 7 Days)</h2>
        {reliabilityRows.filter((r) => r.scenarioId).length === 0 ? (
          <div className="rounded-lg border border-gray-800 bg-gray-900/40 p-6 text-center text-sm text-gray-400">
            No runs recorded in the last 7 days yet.
          </div>
        ) : (
          <div className="overflow-hidden rounded-lg border border-gray-800">
            <table className="w-full text-sm">
              <thead className="bg-gray-900/60 text-xs uppercase text-gray-400">
                <tr>
                  <th className="px-4 py-3 text-left">Scenario</th>
                  <th className="px-4 py-3 text-left">Runs</th>
                  <th className="px-4 py-3 text-left">Reliability</th>
                  <th className="px-4 py-3 text-left">Avg Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-800">
                {reliabilityRows
                  .filter((sc) => sc.scenarioId)
                  .map((sc) => {
                    const total = Number(sc.total);
                    const passed = Number(sc.passed);
                    const failed = Number(sc.failed);
                    const avgMs = Number(sc.avgMs);
                    const pct = total > 0 ? Math.round((passed / total) * 100) : 0;
                    return (
                      <tr key={sc.scenarioId!} className="hover:bg-gray-900/30">
                        <td className="px-4 py-3 font-medium">
                          <Link href={`/scenarios/${sc.scenarioId}`} className="text-gray-100 hover:text-blue-400">
                            {sc.scenarioName || 'Unnamed Flow'}
                          </Link>
                        </td>
                        <td className="px-4 py-3 text-gray-400">
                          <span className="text-green-400">{passed}</span> / <span className="text-red-400">{failed}</span> ({total})
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-3">
                            <div className="h-2 w-28 overflow-hidden rounded-full bg-gray-800">
                              <div
                                className={`h-full rounded-full ${pct >= 90 ? 'bg-emerald-500' : pct >= 60 ? 'bg-amber-400' : 'bg-red-500'}`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <span className="text-xs font-medium text-gray-300">{pct}%</span>
                          </div>
                        </td>
                        <td className="px-4 py-3 text-gray-400">
                          {avgMs > 0 ? `${(avgMs / 1000).toFixed(1)}s` : '-'}
                        </td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Recent Notification Deliveries */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">Recent Notification Deliveries</h2>
          <Link href="/integrations" className="text-xs text-blue-400 hover:underline">
            Manage Channels →
          </Link>
        </div>

        {recentDeliveries.length === 0 ? (
          <div className="rounded-lg border border-gray-800 bg-gray-900/40 p-6 text-center text-sm text-gray-400">
            No channel notifications dispatched yet.
          </div>
        ) : (
          <div className="overflow-hidden rounded-lg border border-gray-800">
            <table className="w-full text-xs">
              <thead className="bg-gray-900/60 uppercase text-gray-400">
                <tr>
                  <th className="px-4 py-2.5 text-left">Channel</th>
                  <th className="px-4 py-2.5 text-left">Name</th>
                  <th className="px-4 py-2.5 text-left">Status</th>
                  <th className="px-4 py-2.5 text-left">Run</th>
                  <th className="px-4 py-2.5 text-left">Details</th>
                  <th className="px-4 py-2.5 text-left">Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-800">
                {recentDeliveries.map((d) => (
                  <tr key={d.id} className="hover:bg-gray-900/30">
                    <td className="px-4 py-2.5 font-mono uppercase text-gray-300">{d.channelType}</td>
                    <td className="px-4 py-2.5 font-medium text-gray-200">{d.channelName}</td>
                    <td className="px-4 py-2.5">
                      <span
                        className={`rounded-full px-2 py-0.5 font-medium ${
                          d.status === 'sent'
                            ? 'bg-green-900/40 text-green-300'
                            : d.status === 'failed'
                            ? 'bg-red-900/40 text-red-300'
                            : 'bg-gray-800 text-gray-400'
                        }`}
                      >
                        {d.status.toUpperCase()}
                      </span>
                    </td>
                    <td className="px-4 py-2.5">
                      <Link href={`/runs/${d.runId}`} className="font-mono text-blue-400 hover:underline">
                        {d.runId.slice(0, 8)}…
                      </Link>
                    </td>
                    <td className="px-4 py-2.5 text-red-300">{d.error || '—'}</td>
                    <td className="px-4 py-2.5 text-gray-400">
                      <LocalTime iso={d.deliveredAt.toISOString()} />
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
