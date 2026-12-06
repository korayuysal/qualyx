import { db } from '@/lib/db';
import { schema } from '@qualyx/core';
import { desc, eq } from 'drizzle-orm';
import Link from 'next/link';
import { requirePageWorkspace } from '@/lib/workspace';

export const dynamic = 'force-dynamic';

export default async function ScenariosPage() {
  const access = await requirePageWorkspace();
  const ws = access.workspace.id;
  const scenarios = await db
    .select()
    .from(schema.scenarios)
    .where(eq(schema.scenarios.workspaceId, ws))
    .orderBy(desc(schema.scenarios.updatedAt));

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">QA Flows &amp; Scenarios</h1>
          <p className="mt-1 text-sm text-gray-400">
            Plain-English E2E flows with structured steps, schedules, and notification channels
          </p>
        </div>
        <Link
          href="/scenarios/new"
          className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500"
        >
          + New AI QA Flow
        </Link>
      </div>

      {scenarios.length === 0 ? (
        <div className="rounded-lg border border-gray-800 bg-gray-900/50 p-8 text-center">
          <p className="text-gray-400">No QA flows yet</p>
          <p className="mt-1 text-sm text-gray-500">
            Describe your first test in plain English — Qualyx will build the steps, schedule, and alerts
          </p>
        </div>
      ) : (
        <div className="grid gap-4">
          {scenarios.map((scenario) => {
            const stepsCount = Array.isArray(scenario.stepsJson) ? scenario.stepsJson.length : 0;
            const valsCount = Array.isArray(scenario.validationsJson) ? scenario.validationsJson.length : 0;
            const chanCount = Array.isArray(scenario.notificationChannelIds)
              ? scenario.notificationChannelIds.length
              : 0;
            return (
              <Link
                key={scenario.id}
                href={`/scenarios/${scenario.id}`}
                className="block rounded-lg border border-gray-800 bg-gray-900/50 p-4 transition-colors hover:border-gray-700"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h3 className="font-semibold text-gray-100">{scenario.name}</h3>
                    <span className="rounded bg-gray-800 px-1.5 py-0.5 text-[11px] uppercase text-gray-300">
                      {scenario.severity || 'medium'}
                    </span>
                    {chanCount > 0 && (
                      <span className="rounded-full bg-blue-900/40 px-2 py-0.5 text-[11px] text-blue-300">
                        {chanCount} channel{chanCount === 1 ? '' : 's'}
                      </span>
                    )}
                  </div>
                  <span className="text-xs text-gray-500">
                    Updated {scenario.updatedAt.toLocaleDateString()}
                  </span>
                </div>
                {scenario.url && (
                  <p className="mt-1 font-mono text-xs text-blue-400">{scenario.url}</p>
                )}
                {scenario.description && (
                  <p className="mt-1 text-sm text-gray-400">{scenario.description}</p>
                )}
                {(stepsCount > 0 || valsCount > 0) && (
                  <div className="mt-2 flex gap-3 text-xs text-gray-500">
                    {stepsCount > 0 && <span>{stepsCount} steps</span>}
                    {valsCount > 0 && <span>{valsCount} validations</span>}
                    <span>Notify: {scenario.notifyOn || 'failure'}</span>
                  </div>
                )}
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}
