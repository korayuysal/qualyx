import { NextResponse } from 'next/server';
import { z } from 'zod';
import { verifyApiOrSession } from '@/lib/api-auth';
import { db } from '@/lib/db';
import { getBoss, JOB_RUN_SCENARIO } from '@/lib/queue';
import { compileQaBriefToFlow, parseNaturalSchedule, schema } from '@qualyx/core';
import { computeNextRunAt, validateCron } from '@/lib/cron';
import { desc, eq } from 'drizzle-orm';

const CreateFlowSchema = z.object({
  brief: z.string().trim().min(3, 'brief is required'),
  name: z.string().trim().optional(),
  url: z.string().url().optional(),
  description: z.string().optional(),
  severity: z.enum(['critical', 'high', 'medium', 'low']).optional(),
  steps: z.array(z.string().trim().min(1)).optional(),
  validations: z.array(z.string().trim().min(1)).optional(),
  schedule_text: z.string().trim().optional(),
  schedule_cron: z.string().trim().optional(),
  human_schedule: z.string().trim().optional(),
  enable_schedule: z.boolean().optional(),
  notification_channel_ids: z.array(z.string().uuid()).optional(),
  notify_on: z.enum(['failure', 'always', 'success']).optional(),
  run_now: z.boolean().default(false),
  callback_url: z.string().url().optional(),
  callback_secret: z.string().optional(),
  external_ref: z.string().optional(),
});

export async function GET(request: Request) {
  const identity = await verifyApiOrSession(request);
  if (!identity.authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const scenarios = await db
    .select()
    .from(schema.scenarios)
    .orderBy(desc(schema.scenarios.updatedAt))
    .limit(50);

  const schedules = await db.select().from(schema.schedules);
  const byScenario = new Map<string, typeof schedules>();
  for (const s of schedules) {
    const arr = byScenario.get(s.scenarioId) ?? [];
    arr.push(s);
    byScenario.set(s.scenarioId, arr);
  }

  return NextResponse.json({
    flows: scenarios.map((sc) => ({
      id: sc.id,
      name: sc.name,
      url: sc.url,
      severity: sc.severity,
      steps: sc.stepsJson ?? [],
      validations: sc.validationsJson ?? [],
      notification_channel_ids: sc.notificationChannelIds ?? [],
      notify_on: sc.notifyOn,
      schedules: (byScenario.get(sc.id) ?? []).map((sch) => ({
        id: sch.id,
        cron_expression: sch.cronExpression,
        human_schedule: sch.humanSchedule,
        enabled: sch.enabled,
        next_run_at: sch.nextRunAt?.toISOString() ?? null,
        last_run_at: sch.lastRunAt?.toISOString() ?? null,
      })),
      updated_at: sc.updatedAt.toISOString(),
    })),
  });
}

export async function POST(request: Request) {
  const identity = await verifyApiOrSession(request);
  if (!identity.authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const raw = await request.json();
  const parsed = CreateFlowSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'Invalid QA flow payload' },
      { status: 400 },
    );
  }

  const data = parsed.data;
  const compiled = compileQaBriefToFlow({
    brief: data.brief,
    url: data.url,
    name: data.name,
  });

  const finalUrl = data.url || compiled.url;
  if (!finalUrl) {
    return NextResponse.json(
      { error: 'Please include a target website URL (e.g. https://app.example.com) in your description or url field.' },
      { status: 400 },
    );
  }

  // Resolve notification channel IDs (explicit > mentioned channel types > defaults)
  let channelIds = data.notification_channel_ids;
  if (!channelIds) {
    const allIntegrations = await db
      .select()
      .from(schema.integrations)
      .where(eq(schema.integrations.enabled, true));
    const matched = new Set<string>();
    for (const chType of compiled.notificationChannels) {
      for (const row of allIntegrations) {
        if (row.type === chType) matched.add(row.id);
      }
    }
    if (matched.size === 0) {
      for (const row of allIntegrations) {
        if (row.isDefault) matched.add(row.id);
      }
    }
    channelIds = Array.from(matched);
  }

  const finalSteps = data.steps && data.steps.length > 0 ? data.steps : compiled.steps;
  const finalValidations =
    data.validations && data.validations.length > 0 ? data.validations : compiled.validations;
  const finalName = data.name?.trim() || compiled.name;
  const finalSeverity = data.severity ?? compiled.severity;
  const finalNotifyOn = data.notify_on ?? compiled.notifyOn;

  const [scenario] = await db
    .insert(schema.scenarios)
    .values({
      name: finalName,
      description: data.description || compiled.summary,
      prompt: compiled.prompt,
      url: finalUrl,
      severity: finalSeverity,
      stepsJson: finalSteps,
      validationsJson: finalValidations,
      notificationChannelIds: channelIds,
      notifyOn: finalNotifyOn,
      createdBy: identity.userId ?? null,
      updatedBy: identity.userId ?? null,
    })
    .returning();

  // Resolve optional schedule (explicit cron/text OR parsed from brief unless disabled)
  let scheduleCron = data.schedule_cron;
  let humanSchedule = data.human_schedule;

  if (!scheduleCron && data.schedule_text) {
    const parsedSched = parseNaturalSchedule(data.schedule_text);
    if (parsedSched) {
      scheduleCron = parsedSched.cronExpression;
      humanSchedule = humanSchedule || parsedSched.humanLabel;
    }
  }
  if (!scheduleCron && data.enable_schedule !== false && compiled.schedule) {
    scheduleCron = compiled.schedule.cronExpression;
    humanSchedule = humanSchedule || compiled.schedule.humanLabel;
  }

  let createdSchedule: typeof schema.schedules.$inferSelect | null = null;
  if (scheduleCron && data.enable_schedule !== false) {
    const cronCheck = validateCron(scheduleCron);
    if (!cronCheck.valid) {
      return NextResponse.json(
        { error: `Invalid schedule cron expression: ${cronCheck.error}` },
        { status: 400 },
      );
    }
    const [sched] = await db
      .insert(schema.schedules)
      .values({
        scenarioId: scenario.id,
        cronExpression: scheduleCron,
        humanSchedule: humanSchedule ?? scheduleCron,
        notificationChannelIds: channelIds,
        enabled: true,
        nextRunAt: computeNextRunAt(scheduleCron),
        createdBy: identity.userId ?? null,
      })
      .returning();
    createdSchedule = sched;
  }

  let createdRunId: string | null = null;
  const appUrl = (process.env.APP_URL || process.env.AUTH_URL || '').replace(/\/$/, '');

  if (data.run_now) {
    const [run] = await db
      .insert(schema.runs)
      .values({
        scenarioId: scenario.id,
        status: 'running',
        triggeredBy: identity.mode === 'api_key' ? 'api' : 'manual',
        triggeredByUser: identity.userId ?? null,
      })
      .returning();
    createdRunId = run.id;

    const boss = await getBoss();
    await boss.send(
      JOB_RUN_SCENARIO,
      {
        runId: run.id,
        scenarioId: scenario.id,
        callbackUrl: data.callback_url,
        callbackSecret: data.callback_secret,
        externalRef: data.external_ref,
        notificationChannelIds: channelIds,
      },
      { id: run.id },
    );
  }

  return NextResponse.json(
    {
      scenario_id: scenario.id,
      schedule_id: createdSchedule?.id ?? null,
      run_id: createdRunId,
      scenario_url: appUrl ? `${appUrl}/scenarios/${scenario.id}` : `/scenarios/${scenario.id}`,
      report_url: createdRunId
        ? appUrl
          ? `${appUrl}/runs/${createdRunId}`
          : `/runs/${createdRunId}`
        : null,
      flow: {
        name: finalName,
        url: finalUrl,
        severity: finalSeverity,
        steps: finalSteps,
        validations: finalValidations,
        notification_channel_ids: channelIds,
        notify_on: finalNotifyOn,
        schedule: createdSchedule
          ? {
              id: createdSchedule.id,
              cron_expression: createdSchedule.cronExpression,
              human_schedule: createdSchedule.humanSchedule,
              next_run_at: createdSchedule.nextRunAt?.toISOString() ?? null,
            }
          : null,
      },
    },
    { status: 201 },
  );
}
