import { NextResponse } from 'next/server';
import { z } from 'zod';
import { foreignChannelIds, requireWorkspace } from '@/lib/workspace';
import { isValidUuid, parseJsonBody } from '@/lib/http';
import { db } from '@/lib/db';
import { HttpUrlSchema, changedFields, schema } from '@qualyx/core';
import { audit } from '@/lib/audit';
import { and, eq } from 'drizzle-orm';
import { parse as parseYaml } from 'yaml';

const ChannelIdsSchema = z.array(z.string().uuid()).max(20);

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const gate = await requireWorkspace(request, 'read');
  if (!gate.ok) return gate.response;
  const { access } = gate;

  const { id } = await params;
  if (!isValidUuid(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const [scenario] = await db
    .select()
    .from(schema.scenarios)
    .where(and(eq(schema.scenarios.id, id), eq(schema.scenarios.workspaceId, access.workspace.id)))
    .limit(1);

  if (!scenario) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  return NextResponse.json(scenario);
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const gate = await requireWorkspace(request, 'edit');
  if (!gate.ok) return gate.response;
  const { access } = gate;

  const { id } = await params;
  if (!isValidUuid(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const bodyRes = await parseJsonBody<Record<string, unknown>>(request);
  if (!bodyRes.ok) return bodyRes.response;
  const body = bodyRes.data;

  const {
    name,
    description,
    prompt,
    url,
    yamlContent,
    severity,
    stepsJson,
    validationsJson,
    notificationChannelIds,
    notifyOn,
    testDataEnabled,
    paymentTestMode,
  } = body as {
    name?: string;
    description?: string;
    prompt?: string;
    url?: string;
    yamlContent?: string;
    severity?: 'critical' | 'high' | 'medium' | 'low';
    stepsJson?: string[] | null;
    validationsJson?: string[] | null;
    notificationChannelIds?: unknown;
    notifyOn?: 'failure' | 'always' | 'success';
    testDataEnabled?: unknown;
    paymentTestMode?: unknown;
  };

  if (prompt !== undefined && yamlContent !== undefined) {
    return NextResponse.json(
      { error: 'Update either prompt or YAML, not both' },
      { status: 400 },
    );
  }

  if (url !== undefined && !HttpUrlSchema.safeParse(url).success) {
    return NextResponse.json({ error: 'Website must be a valid http:// or https:// URL' }, { status: 400 });
  }

  if (yamlContent !== undefined) {
    try {
      parseYaml(yamlContent);
    } catch (e) {
      return NextResponse.json(
        { error: `Invalid YAML: ${e instanceof Error ? e.message : 'Parse error'}` },
        { status: 400 },
      );
    }
  }

  let validatedChannels: string[] | undefined;
  if (notificationChannelIds !== undefined) {
    const parsedCh = ChannelIdsSchema.safeParse(notificationChannelIds);
    if (!parsedCh.success) {
      return NextResponse.json(
        { error: 'notificationChannelIds must be an array of up to 20 valid UUIDs' },
        { status: 400 },
      );
    }
    validatedChannels = parsedCh.data;
    if ((await foreignChannelIds(access.workspace.id, validatedChannels)).length > 0) {
      return NextResponse.json({ error: 'notificationChannelIds must be channels of this workspace' }, { status: 400 });
    }
  }

  const updates: Partial<typeof schema.scenarios.$inferInsert> = {
    updatedBy: access.userId ?? null,
    updatedAt: new Date(),
  };
  if (name !== undefined) updates.name = name;
  if (description !== undefined) updates.description = description || null;
  if (severity && ['critical', 'high', 'medium', 'low'].includes(severity)) updates.severity = severity;
  if (stepsJson !== undefined) updates.stepsJson = stepsJson;
  if (validationsJson !== undefined) updates.validationsJson = validationsJson;
  if (validatedChannels !== undefined) updates.notificationChannelIds = validatedChannels;
  if (notifyOn && ['failure', 'always', 'success'].includes(notifyOn)) updates.notifyOn = notifyOn;
  if (typeof testDataEnabled === 'boolean') updates.testDataEnabled = testDataEnabled;
  if (typeof paymentTestMode === 'boolean') updates.paymentTestMode = paymentTestMode;

  if (prompt !== undefined) {
    updates.prompt = prompt;
    updates.yamlContent = null;
    // If prompt was edited without explicitly sending stepsJson, clear stale compiled steps so the edited prompt runs
    if (stepsJson === undefined) {
      updates.stepsJson = null;
    }
  }
  if (url !== undefined) updates.url = url;
  if (yamlContent !== undefined) {
    updates.yamlContent = yamlContent;
    updates.prompt = null;
    updates.url = null;
    updates.stepsJson = null;
    updates.validationsJson = null;
  }

  const updated = await db.transaction(async (tx) => {
    const where = and(eq(schema.scenarios.id, id), eq(schema.scenarios.workspaceId, access.workspace.id));
    const [before] = await tx.select().from(schema.scenarios).where(where).for('update');
    if (!before) return null;
    const [row] = await tx.update(schema.scenarios).set(updates).where(where).returning();
    const changed = changedFields(before, updates, ['updatedAt', 'updatedBy']);
    if (changed.length > 0) {
      await audit(tx, access, request, {
        action: 'scenario.update',
        targetType: 'scenario',
        targetId: id,
        metadata: { name: row.name, changed },
      });
    }
    return row;
  });

  if (!updated) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  return NextResponse.json(updated);
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const gate = await requireWorkspace(request, 'edit');
  if (!gate.ok) return gate.response;
  const { access } = gate;

  const { id } = await params;
  if (!isValidUuid(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const deleted = await db.transaction(async (tx) => {
    // Its schedules go with it (on delete cascade): name them in the event.
    const schedules = await tx
      .select({ id: schema.schedules.id })
      .from(schema.schedules)
      .where(and(eq(schema.schedules.scenarioId, id), eq(schema.schedules.workspaceId, access.workspace.id)));
    const rows = await tx
      .delete(schema.scenarios)
      .where(and(eq(schema.scenarios.id, id), eq(schema.scenarios.workspaceId, access.workspace.id)))
      .returning({ id: schema.scenarios.id, name: schema.scenarios.name });
    if (rows[0]) {
      await audit(tx, access, request, {
        action: 'scenario.delete',
        targetType: 'scenario',
        targetId: id,
        metadata: { name: rows[0].name, deletedScheduleIds: schedules.map((s) => s.id) },
      });
    }
    return rows;
  });
  if (deleted.length === 0) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  return NextResponse.json({ success: true });
}
