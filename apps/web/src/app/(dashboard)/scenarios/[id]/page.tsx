import { db } from '@/lib/db';
import { schema } from '@qualyx/core';
import { and, desc, eq, ne } from 'drizzle-orm';
import { notFound } from 'next/navigation';
import { isValidUuid } from '@/lib/http';
import { ScenarioEditor } from './editor';
import { requirePageWorkspace } from '@/lib/workspace';

export const dynamic = 'force-dynamic';

export default async function ScenarioDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const access = await requirePageWorkspace();
  const ws = access.workspace.id;
  const { id } = await params;
  if (!isValidUuid(id)) notFound();

  const [scenario] = await db
    .select()
    .from(schema.scenarios)
    .where(and(eq(schema.scenarios.id, id), eq(schema.scenarios.workspaceId, ws)))
    .limit(1);

  if (!scenario) notFound();

  const recentRuns = await db
    .select()
    .from(schema.runs)
    .where(eq(schema.runs.scenarioId, id))
    .orderBy(desc(schema.runs.startedAt))
    .limit(5);

  const integrations = await db
    .select({
      id: schema.integrations.id,
      type: schema.integrations.type,
      name: schema.integrations.name,
      enabled: schema.integrations.enabled,
    })
    .from(schema.integrations)
    .where(and(eq(schema.integrations.workspaceId, ws), ne(schema.integrations.type, 'mailosaur')));

  const linkedSchedules = await db
    .select()
    .from(schema.schedules)
    .where(eq(schema.schedules.scenarioId, id));

  return (
    <div className="space-y-6">
      <ScenarioEditor
        scenario={{
          ...scenario,
          updatedAt: scenario.updatedAt.toISOString(),
        }}
        recentRuns={recentRuns.map((r) => ({
          ...r,
          startedAt: r.startedAt.toISOString(),
        }))}
        integrations={integrations}
        linkedSchedules={linkedSchedules.map((s) => ({
          id: s.id,
          cronExpression: s.cronExpression,
          humanSchedule: s.humanSchedule,
          enabled: s.enabled,
          nextRunAt: s.nextRunAt?.toISOString() ?? null,
        }))}
      />
    </div>
  );
}
