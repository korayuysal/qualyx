import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireWorkspace } from '@/lib/workspace';
import { parseJsonBody } from '@/lib/http';
import { db } from '@/lib/db';
import { compileQaBriefToFlow, schema } from '@qualyx/core';
import { previewNextRuns, validateCron } from '@/lib/cron';
import { eq } from 'drizzle-orm';

const CompileBodySchema = z.object({
  brief: z.string().trim().min(3, 'Please describe what you want to test'),
  url: z.string().trim().optional(),
  name: z.string().trim().optional(),
});

export async function POST(request: Request) {
  const gate = await requireWorkspace(request, 'read');
  if (!gate.ok) return gate.response;
  const { access } = gate;

  const bodyRes = await parseJsonBody(request);
  if (!bodyRes.ok) return bodyRes.response;

  const parsed = CompileBodySchema.safeParse(bodyRes.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? 'Invalid brief' },
      { status: 400 },
    );
  }

  const flow = compileQaBriefToFlow({
    brief: parsed.data.brief,
    url: parsed.data.url || undefined,
    name: parsed.data.name || undefined,
  });

  const allIntegrations = await db
    .select()
    .from(schema.integrations)
    .where(eq(schema.integrations.workspaceId, access.workspace.id));
  // Mailosaur is a test inbox, not a channel that receives reports.
  const enabledIntegrations = allIntegrations.filter((i) => i.enabled && i.type !== 'mailosaur');
  const matchedIds = new Set<string>();

  for (const chType of flow.notificationChannels) {
    for (const row of enabledIntegrations) {
      if (row.type === chType) matchedIds.add(row.id);
    }
  }
  if (matchedIds.size === 0) {
    for (const row of enabledIntegrations) {
      if (row.isDefault) matchedIds.add(row.id);
    }
  }

  let nextRuns: string[] = [];
  if (flow.schedule && validateCron(flow.schedule.cronExpression).valid) {
    nextRuns = previewNextRuns(flow.schedule.cronExpression, 3).map((d) => d.toISOString());
  }

  return NextResponse.json({
    flow,
    matchedChannelIds: Array.from(matchedIds),
    unconfiguredChannelTypes: flow.notificationChannels.filter(
      (t) => !enabledIntegrations.some((i) => i.type === t),
    ),
    nextRuns,
  });
}
