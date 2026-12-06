import { NextResponse } from 'next/server';
import { requireWorkspace } from '@/lib/workspace';
import { db } from '@/lib/db';
import { changedFields, schema } from '@qualyx/core';
import { audit } from '@/lib/audit';
import { and, eq } from 'drizzle-orm';
import { validateCron, computeNextRunAt } from '@/lib/cron';
import { isPlainObject, isValidUuid, parseJsonBody } from '@/lib/http';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const gate = await requireWorkspace(request, 'read');
  if (!gate.ok) return gate.response;
  const { access } = gate;

  const { id } = await params;
  if (!isValidUuid(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const [schedule] = await db
    .select()
    .from(schema.schedules)
    .where(and(eq(schema.schedules.id, id), eq(schema.schedules.workspaceId, access.workspace.id)))
    .limit(1);

  if (!schedule) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  return NextResponse.json(schedule);
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const gate = await requireWorkspace(request, 'edit');
  if (!gate.ok) return gate.response;
  const { access } = gate;

  const { id } = await params;
  if (!isValidUuid(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const bodyRes = await parseJsonBody(request);
  if (!bodyRes.ok) return bodyRes.response;
  if (!isPlainObject(bodyRes.data)) return NextResponse.json({ error: 'Expected a JSON object' }, { status: 400 });
  const { cronExpression, enabled } = bodyRes.data as {
    cronExpression?: string;
    enabled?: boolean;
  };

  const patch: Partial<typeof schema.schedules.$inferInsert> = {
    updatedAt: new Date(),
  };

  if (cronExpression !== undefined) {
    const cronCheck = validateCron(cronExpression);
    if (!cronCheck.valid) {
      return NextResponse.json(
        { error: `Invalid cron: ${cronCheck.error}` },
        { status: 400 },
      );
    }
    patch.cronExpression = cronExpression;
    patch.nextRunAt = computeNextRunAt(cronExpression);
  }

  if (enabled !== undefined) {
    patch.enabled = enabled;
  }

  const updated = await db.transaction(async (tx) => {
    const where = and(eq(schema.schedules.id, id), eq(schema.schedules.workspaceId, access.workspace.id));
    const [before] = await tx.select().from(schema.schedules).where(where).for('update');
    if (!before) return null;
    const [row] = await tx.update(schema.schedules).set(patch).where(where).returning();
    const changed = changedFields(before, patch, ['updatedAt', 'nextRunAt']);
    if (changed.length > 0) {
      await audit(tx, access, request, {
        action: 'schedule.update',
        targetType: 'schedule',
        targetId: id,
        metadata: {
          scenarioId: row.scenarioId,
          changed,
          cronExpression: row.cronExpression,
          enabled: row.enabled,
        },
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
  { params }: { params: Promise<{ id: string }> }
) {
  const gate = await requireWorkspace(request, 'edit');
  if (!gate.ok) return gate.response;
  const { access } = gate;

  const { id } = await params;
  if (!isValidUuid(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const deleted = await db.transaction(async (tx) => {
    const rows = await tx
      .delete(schema.schedules)
      .where(and(eq(schema.schedules.id, id), eq(schema.schedules.workspaceId, access.workspace.id)))
      .returning({ id: schema.schedules.id, scenarioId: schema.schedules.scenarioId });
    if (rows[0]) {
      await audit(tx, access, request, {
        action: 'schedule.delete',
        targetType: 'schedule',
        targetId: id,
        metadata: { scenarioId: rows[0].scenarioId },
      });
    }
    return rows;
  });
  if (deleted.length === 0) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  return NextResponse.json({ success: true });
}
