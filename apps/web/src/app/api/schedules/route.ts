import { NextResponse } from 'next/server';
import { verifyApiOrSession } from '@/lib/api-auth';
import { db } from '@/lib/db';
import { parseNaturalSchedule, schema } from '@qualyx/core';
import { desc, eq } from 'drizzle-orm';
import { validateCron, computeNextRunAt } from '@/lib/cron';

export async function GET(request: Request) {
  const identity = await verifyApiOrSession(request);
  if (!identity.authorized) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const schedules = await db
    .select({
      id: schema.schedules.id,
      scenarioId: schema.schedules.scenarioId,
      scenarioName: schema.scenarios.name,
      cronExpression: schema.schedules.cronExpression,
      humanSchedule: schema.schedules.humanSchedule,
      notificationChannelIds: schema.schedules.notificationChannelIds,
      enabled: schema.schedules.enabled,
      lastRunAt: schema.schedules.lastRunAt,
      nextRunAt: schema.schedules.nextRunAt,
      createdAt: schema.schedules.createdAt,
      updatedAt: schema.schedules.updatedAt,
    })
    .from(schema.schedules)
    .innerJoin(schema.scenarios, eq(schema.schedules.scenarioId, schema.scenarios.id))
    .orderBy(desc(schema.schedules.updatedAt));

  return NextResponse.json(schedules);
}

export async function POST(request: Request) {
  const identity = await verifyApiOrSession(request);
  if (!identity.authorized) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const body = await request.json();
  const scenarioId: string | undefined = body.scenarioId;
  let cronExpression: string | undefined = body.cronExpression;
  let humanSchedule: string | undefined = body.humanSchedule;
  const scheduleText: string | undefined = body.scheduleText;
  const enabled: boolean = body.enabled ?? true;
  const notificationChannelIds: string[] = Array.isArray(body.notificationChannelIds)
    ? body.notificationChannelIds.map(String)
    : [];

  if (!cronExpression && scheduleText) {
    const parsed = parseNaturalSchedule(scheduleText);
    if (!parsed) {
      return NextResponse.json(
        { error: `Could not understand schedule "${scheduleText}". Try "every 15 minutes", "weekdays at 9am", or a 5-field cron.` },
        { status: 400 },
      );
    }
    cronExpression = parsed.cronExpression;
    humanSchedule = humanSchedule || parsed.humanLabel;
  }

  if (!scenarioId || !cronExpression) {
    return NextResponse.json(
      { error: 'scenarioId and either cronExpression or scheduleText are required' },
      { status: 400 },
    );
  }

  const cronCheck = validateCron(cronExpression);
  if (!cronCheck.valid) {
    return NextResponse.json({ error: `Invalid cron: ${cronCheck.error}` }, { status: 400 });
  }

  const [scenario] = await db
    .select({ id: schema.scenarios.id })
    .from(schema.scenarios)
    .where(eq(schema.scenarios.id, scenarioId))
    .limit(1);

  if (!scenario) {
    return NextResponse.json({ error: 'Scenario not found' }, { status: 404 });
  }

  const nextRunAt = computeNextRunAt(cronExpression);

  const [created] = await db
    .insert(schema.schedules)
    .values({
      scenarioId,
      cronExpression,
      humanSchedule: humanSchedule || cronExpression,
      notificationChannelIds,
      enabled,
      nextRunAt,
      createdBy: identity.userId ?? null,
    })
    .returning();

  return NextResponse.json(
    {
      id: created.id,
      cronExpression: created.cronExpression,
      humanSchedule: created.humanSchedule,
      nextRunAt: created.nextRunAt?.toISOString() ?? null,
    },
    { status: 201 },
  );
}
