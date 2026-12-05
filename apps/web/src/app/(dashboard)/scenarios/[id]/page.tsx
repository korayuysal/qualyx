import { db } from '@/lib/db';
import { schema } from '@qualyx/core';
import { desc, eq, ne } from 'drizzle-orm';
import { notFound } from 'next/navigation';
import { isValidUuid } from '@/lib/http';
import { ScenarioEditor } from './editor';

export const dynamic = 'force-dynamic';

export default async function ScenarioDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  if (!isValidUuid(id)) notFound();

  const [scenario] = await db
    .select()
    .from(schema.scenarios)
    .where(eq(schema.scenarios.id, id))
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
    .where(ne(schema.integrations.type, 'mailosaur'));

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
