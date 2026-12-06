import { db } from '@/lib/db';
import { schema } from '@qualyx/core';
import { desc, eq } from 'drizzle-orm';
import Link from 'next/link';
import { LocalTime } from '@/components/local-time';
import { requirePageWorkspace } from '@/lib/workspace';

export const dynamic = 'force-dynamic';

export default async function RunsPage() {
  const access = await requirePageWorkspace();
  const ws = access.workspace.id;
  const runs = await db
    .select({
      id: schema.runs.id,
      status: schema.runs.status,
      totalTests: schema.runs.totalTests,
      passed: schema.runs.passed,
      failed: schema.runs.failed,
      skipped: schema.runs.skipped,
      duration: schema.runs.duration,
      environment: schema.runs.environment,
      triggeredBy: schema.runs.triggeredBy,
      startedAt: schema.runs.startedAt,
      completedAt: schema.runs.completedAt,
      scenarioName: schema.scenarios.name,
    })
    .from(schema.runs)
    .leftJoin(schema.scenarios, eq(schema.runs.scenarioId, schema.scenarios.id))
    .where(eq(schema.runs.workspaceId, ws))
    .orderBy(desc(schema.runs.startedAt))
    .limit(50);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">Test Runs &amp; Reports</h1>
          <p className="mt-1 text-sm text-gray-400">
            Live executions, visual evidence, and exportable HTML/JSON QA reports
          </p>
        </div>
        <Link
          href="/scenarios/new"
          className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500"
        >
          + New QA Flow
        </Link>
      </div>

      {runs.length === 0 ? (
        <div className="rounded-lg border border-gray-800 bg-gray-900/50 p-8 text-center">
          <p className="text-gray-400">No test runs yet</p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-lg border border-gray-800">
          <table className="w-full text-sm">
            <thead className="bg-gray-900/50">
              <tr>
                <th className="px-4 py-3 text-left font-medium text-gray-400">Status</th>
                <th className="px-4 py-3 text-left font-medium text-gray-400">Scenario</th>
                <th className="px-4 py-3 text-left font-medium text-gray-400">Result</th>
                <th className="px-4 py-3 text-left font-medium text-gray-400">Pass Rate</th>
                <th className="px-4 py-3 text-left font-medium text-gray-400">Duration</th>
                <th className="px-4 py-3 text-left font-medium text-gray-400">Trigger</th>
                <th className="px-4 py-3 text-left font-medium text-gray-400">Started</th>
                <th className="px-4 py-3 text-right font-medium text-gray-400">Report</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-800">
              {runs.map((run) => {
                const passRate = run.totalTests > 0 ? Math.round((run.passed / run.totalTests) * 100) : 0;
                return (
                  <tr key={run.id} className="hover:bg-gray-900/30">
                    <td className="px-4 py-3">
                      <Link href={`/runs/${run.id}`} className="inline-flex items-center">
                        <span className={`rounded-full px-2 py-0.5 text-xs ${
                          run.status === 'running'
                            ? 'bg-yellow-900/50 text-yellow-300'
                            : run.status === 'cancelled'
                            ? 'bg-gray-700/50 text-gray-300'
                            : run.failed > 0 || run.status === 'failed'
                            ? 'bg-red-900/50 text-red-300'
                            : 'bg-green-900/50 text-green-300'
                        }`}>
                          {run.status === 'running'
                            ? 'Running'
                            : run.status === 'cancelled'
                            ? 'Cancelled'
                            : run.failed > 0 || run.status === 'failed'
                            ? 'Failed'
                            : 'Passed'}
                        </span>
                      </Link>
                    </td>
                    <td className="px-4 py-3 font-medium text-gray-100">
                      <Link href={`/runs/${run.id}`} className="hover:text-blue-400">
                        {run.scenarioName || 'Ad-hoc QA Run'}
                      </Link>
                    </td>
                    <td className="px-4 py-3">
                      <Link href={`/runs/${run.id}`}>
                        <span className="text-green-400">{run.passed}</span>
                        {' / '}
                        <span className="text-red-400">{run.failed}</span>
                        {run.skipped > 0 && (
                          <> / <span className="text-gray-500">{run.skipped}</span></>
                        )}
                      </Link>
                    </td>
                    <td className="px-4 py-3 text-gray-300">{passRate}%</td>
                    <td className="px-4 py-3 text-gray-400">
                      {run.duration ? `${(run.duration / 1000).toFixed(1)}s` : '-'}
                    </td>
                    <td className="px-4 py-3 text-gray-400 capitalize">{run.triggeredBy}</td>
                    <td className="px-4 py-3 text-gray-400">
                      <LocalTime iso={run.startedAt.toISOString()} />
                    </td>
                    <td className="px-4 py-3 text-right">
                      <a
                        href={`/api/runs/${run.id}/report?format=html`}
                        target="_blank"
                        rel="noreferrer"
                        className="text-xs text-blue-400 hover:underline"
                      >
                        HTML ↗
                      </a>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
