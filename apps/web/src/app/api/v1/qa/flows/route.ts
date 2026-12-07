import { NextResponse } from 'next/server';
import { z } from 'zod';
import { foreignChannelIds, requireWorkspace } from '@/lib/workspace';
import { getAppBaseUrl, parseJsonBody } from '@/lib/http';
import { db } from '@/lib/db';
import { audit, auditActorForTriggers } from '@/lib/audit';
import { getBoss } from '@/lib/queue';
import { guardRunLimits, runLimitResponse } from '@/lib/limits';
import {
  HttpUrlSchema,
  HttpsUrlSchema,
  RunLimitError,
  compileQaBriefToFlow,
  enqueueRunJob,
  parseNaturalSchedule,
  schema,
} from '@qualyx/core';
import { computeNextRunAt, validateCron } from '@/lib/cron';
import { and, desc, eq, ne } from 'drizzle-orm';

const CreateFlowSchema = z.object({
  brief: z.string().trim().min(3, 'brief is required'),
  name: z.string().trim().optional(),
  url: HttpUrlSchema.optional(),
  description: z.string().optional(),
  severity: z.enum(['critical', 'high', 'medium', 'low']).optional(),
  steps: z.array(z.string().trim().min(1)).optional(),
  validations: z.array(z.string().trim().min(1)).optional(),
  schedule_text: z.string().trim().optional(),
  schedule_cron: z.string().trim().optional(),
  human_schedule: z.string().trim().optional(),
  enable_schedule: z.boolean().optional(),
  notification_channel_ids: z.array(z.string().uuid()).max(20).optional(),
  notify_on: z.enum(['failure', 'always', 'success']).optional(),
  test_data: z.boolean().optional(), // fake customer/traveler data; suggested from the brief when omitted
  payment_test_mode: z.boolean().optional(), // site pays in test mode: allow paying with test cards
  run_now: z.boolean().default(false),
  callback_url: HttpsUrlSchema.optional(),
  callback_secret: z.string().max(256).optional(),
  external_ref: z.string().max(200).optional(),
});

export async function GET(request: Request) {
  const gate = await requireWorkspace(request, 'read');
  if (!gate.ok) return gate.response;
  const { access } = gate;

  const scenarios = await db
    .select()
    .from(schema.scenarios)
    .where(eq(schema.scenarios.workspaceId, access.workspace.id))
    .orderBy(desc(schema.scenarios.updatedAt))
    .limit(50);

  const schedules = await db
    .select()
    .from(schema.schedules)
    .where(eq(schema.schedules.workspaceId, access.workspace.id));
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
      test_data: sc.testDataEnabled,
      payment_test_mode: sc.paymentTestMode,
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
  const gate = await requireWorkspace(request, 'edit');
  if (!gate.ok) return gate.response;
  const { access } = gate;

  const bodyRes = await parseJsonBody(request);
  if (!bodyRes.ok) return bodyRes.response;

  const parsed = CreateFlowSchema.safeParse(bodyRes.data);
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
  if (!finalUrl || !HttpUrlSchema.safeParse(finalUrl).success) {
    return NextResponse.json(
      { error: 'Please include a valid http(s) website URL (e.g. https://app.example.com) in your description or url field.' },
      { status: 400 },
    );
  }

  // Validate schedule BEFORE writing anything to PostgreSQL
  let scheduleCron = data.schedule_cron;
  let humanSchedule = data.human_schedule;

  if (!scheduleCron && data.schedule_text) {
    const parsedSched = parseNaturalSchedule(data.schedule_text);
    if (!parsedSched) {
      return NextResponse.json(
        {
          error: `Could not understand schedule "${data.schedule_text}". Use an exact interval (e.g. every 15 minutes, hourly, weekdays at 9am) or a 5-field cron.`,
        },
        { status: 400 },
      );
    }
    scheduleCron = parsedSched.cronExpression;
    humanSchedule = humanSchedule || parsedSched.humanLabel;
  }
  if (!scheduleCron && data.enable_schedule !== false && compiled.schedule) {
    scheduleCron = compiled.schedule.cronExpression;
    humanSchedule = humanSchedule || compiled.schedule.humanLabel;
  }

  let nextRunAt: Date | null = null;
  if (scheduleCron && data.enable_schedule !== false) {
    const cronCheck = validateCron(scheduleCron);
    if (!cronCheck.valid) {
      return NextResponse.json(
        { error: `Invalid schedule cron expression: ${cronCheck.error}` },
        { status: 400 },
      );
    }
    nextRunAt = computeNextRunAt(scheduleCron);
  }

  // Resolve notification channel IDs (explicit > mentioned channel types > defaults)
  let channelIds = data.notification_channel_ids;
  if (channelIds && (await foreignChannelIds(access.workspace.id, channelIds)).length > 0) {
    return NextResponse.json({ error: 'notification_channel_ids must be channels of this workspace' }, { status: 400 });
  }
  if (channelIds === undefined) {
    const allIntegrations = await db
      .select()
      .from(schema.integrations)
      .where(
        and(
          eq(schema.integrations.workspaceId, access.workspace.id),
          eq(schema.integrations.enabled, true),
          ne(schema.integrations.type, 'mailosaur'),
        ),
      );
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
  const finalTestData = data.test_data ?? compiled.testDataEnabled;
  const finalPaymentTestMode = data.payment_test_mode ?? false;

  // Atomic transaction for scenario + optional schedule + optional run record
  let created;
  try {
    created = await db.transaction(async (tx) => {
      // Checked first, so a refused run_now saves nothing and the caller can simply retry.
      if (data.run_now) await guardRunLimits(tx, access.workspace.id);
      await auditActorForTriggers(tx, access, request);
      const [sc] = await tx
        .insert(schema.scenarios)
        .values({
          workspaceId: access.workspace.id,
          name: finalName,
          description: data.description || compiled.summary,
          prompt: compiled.prompt,
          url: finalUrl,
          severity: finalSeverity,
          stepsJson: finalSteps,
          validationsJson: finalValidations,
          notificationChannelIds: channelIds,
          notifyOn: finalNotifyOn,
          testDataEnabled: finalTestData,
          paymentTestMode: finalPaymentTestMode,
          createdBy: access.userId ?? null,
          updatedBy: access.userId ?? null,
        })
        .returning();
      await audit(tx, access, request, {
        action: 'scenario.create',
        targetType: 'scenario',
        targetId: sc.id,
        metadata: { name: sc.name, via: 'qa_flow' },
      });

      let sched: typeof schema.schedules.$inferSelect | null = null;
      if (scheduleCron && nextRunAt && data.enable_schedule !== false) {
        const [insertedSched] = await tx
          .insert(schema.schedules)
          .values({
            workspaceId: access.workspace.id,
            scenarioId: sc.id,
            cronExpression: scheduleCron,
            humanSchedule: humanSchedule ?? scheduleCron,
            notificationChannelIds: channelIds,
            enabled: true,
            nextRunAt,
            createdBy: access.userId ?? null,
          })
          .returning();
        sched = insertedSched;
        await audit(tx, access, request, {
          action: 'schedule.create',
          targetType: 'schedule',
          targetId: insertedSched.id,
          metadata: { scenarioId: sc.id, cronExpression: scheduleCron, enabled: true, via: 'qa_flow' },
        });
      }

      let runRow: typeof schema.runs.$inferSelect | null = null;
      if (data.run_now) {
        const [insertedRun] = await tx
          .insert(schema.runs)
          .values({
            workspaceId: access.workspace.id,
            scenarioId: sc.id,
            status: 'running',
            triggeredBy: access.mode === 'api_key' ? 'api' : 'manual',
            triggeredByUser: access.userId ?? null,
          })
          .returning();
        runRow = insertedRun;
      }

      return { scenario: sc, createdSchedule: sched, createdRun: runRow };
    });
  } catch (err) {
    if (err instanceof RunLimitError) return runLimitResponse(err);
    throw err;
  }
  const { scenario, createdSchedule, createdRun } = created;

  if (createdRun) {
    try {
      await enqueueRunJob(
        await getBoss(),
        {
          runId: createdRun.id,
          scenarioId: scenario.id,
          callbackUrl: data.callback_url,
          callbackSecret: data.callback_secret,
          externalRef: data.external_ref,
          notificationChannelIds: channelIds,
        },
      );
    } catch (err) {
      await db
        .update(schema.runs)
        .set({
          status: 'failed',
          completedAt: new Date(),
          resultJson: { error: err instanceof Error ? err.message : 'Queue dispatch failed' },
        })
        .where(eq(schema.runs.id, createdRun.id));
      return NextResponse.json(
        { error: 'Scenario saved, but failed to enqueue immediate run' },
        { status: 503 },
      );
    }
  }

  const appUrl = getAppBaseUrl();
  return NextResponse.json(
    {
      scenario_id: scenario.id,
      schedule_id: createdSchedule?.id ?? null,
      run_id: createdRun?.id ?? null,
      scenario_url: appUrl ? `${appUrl}/scenarios/${scenario.id}` : `/scenarios/${scenario.id}`,
      report_url: createdRun
        ? appUrl
          ? `${appUrl}/runs/${createdRun.id}`
          : `/runs/${createdRun.id}`
        : null,
      flow: {
        name: finalName,
        url: finalUrl,
        severity: finalSeverity,
        steps: finalSteps,
        validations: finalValidations,
        notification_channel_ids: channelIds,
        notify_on: finalNotifyOn,
        test_data: finalTestData,
        payment_test_mode: finalPaymentTestMode,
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
