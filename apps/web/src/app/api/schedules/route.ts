import { NextResponse } from 'next/server';
import { z } from 'zod';
import { foreignChannelIds, requireWorkspace } from '@/lib/workspace';
import { isValidUuid, parseJsonBody } from '@/lib/http';
import { db } from '@/lib/db';
import { audit } from '@/lib/audit';
import { parseNaturalSchedule, schema } from '@qualyx/core';
import { and, desc, eq } from 'drizzle-orm';
import { validateCron, computeNextRunAt } from '@/lib/cron';

const ChannelIdsSchema = z.array(z.string().uuid()).max(20);

export async function GET(request: Request) {
  const gate = await requireWorkspace(request, 'read');
  if (!gate.ok) return gate.response;
  const { access } = gate;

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
    .where(eq(schema.schedules.workspaceId, access.workspace.id))
    .orderBy(desc(schema.schedules.updatedAt));

  return NextResponse.json(schedules);
}

export async function POST(request: Request) {
  const gate = await requireWorkspace(request, 'edit');
  if (!gate.ok) return gate.response;
  const { access } = gate;

  const bodyRes = await parseJsonBody<Record<string, unknown>>(request);
  if (!bodyRes.ok) return bodyRes.response;
  const body = bodyRes.data;

  const scenarioId = typeof body.scenarioId === 'string' ? body.scenarioId : '';
  let cronExpression = typeof body.cronExpression === 'string' ? body.cronExpression.trim() : undefined;
  let humanSchedule = typeof body.humanSchedule === 'string' ? body.humanSchedule.trim() : undefined;
  const scheduleText = typeof body.scheduleText === 'string' ? body.scheduleText.trim() : undefined;
  const enabled = typeof body.enabled === 'boolean' ? body.enabled : true;

  let notificationChannelIds: string[] = [];
  if (body.notificationChannelIds !== undefined) {
    const chParsed = ChannelIdsSchema.safeParse(body.notificationChannelIds);
    if (!chParsed.success) {
      return NextResponse.json(
        { error: 'notificationChannelIds must be an array of up to 20 valid UUIDs' },
        { status: 400 },
      );
    }
    notificationChannelIds = chParsed.data;
    if ((await foreignChannelIds(access.workspace.id, notificationChannelIds)).length > 0) {
      return NextResponse.json({ error: 'notificationChannelIds must be channels of this workspace' }, { status: 400 });
    }
  }

  if (!cronExpression && scheduleText) {
    const parsed = parseNaturalSchedule(scheduleText);
    if (!parsed) {
      return NextResponse.json(
        {
          error: `Could not understand schedule "${scheduleText}". Try "every 15 minutes", "weekdays at 9am", or a 5-field cron.`,
        },
        { status: 400 },
      );
    }
    cronExpression = parsed.cronExpression;
    humanSchedule = humanSchedule || parsed.humanLabel;
  }

  if (!isValidUuid(scenarioId) || !cronExpression) {
    return NextResponse.json(
      { error: 'Valid scenarioId UUID and either cronExpression or scheduleText are required' },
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
    .where(and(eq(schema.scenarios.id, scenarioId), eq(schema.scenarios.workspaceId, access.workspace.id)))
    .limit(1);

  if (!scenario) {
    return NextResponse.json({ error: 'Scenario not found' }, { status: 404 });
  }

  const nextRunAt = computeNextRunAt(cronExpression);

  const created = await db.transaction(async (tx) => {
    const [row] = await tx
    .insert(schema.schedules)
    .values({
      workspaceId: access.workspace.id,
      scenarioId,
      cronExpression,
      humanSchedule: humanSchedule || cronExpression,
      notificationChannelIds,
      enabled,
      nextRunAt,
      createdBy: access.userId ?? null,
    })
    .returning();
    await audit(tx, access, request, {
      action: 'schedule.create',
      targetType: 'schedule',
      targetId: row.id,
      metadata: { scenarioId, cronExpression: row.cronExpression, enabled: row.enabled },
    });
    return row;
  });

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
