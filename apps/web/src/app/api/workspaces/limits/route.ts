import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { schema, workspaceRunLimits, workspaceRunUsage } from '@qualyx/core';
import { db } from '@/lib/db';
import { isPlainObject, parseJsonBody } from '@/lib/http';
import { requireWorkspace } from '@/lib/workspace';
import { audit } from '@/lib/audit';

const FIELDS = {
  max_runs_per_day: 'maxRunsPerDay',
  max_concurrent_runs: 'maxConcurrentRuns',
  monthly_budget_usd: 'monthlyBudgetUsd',
} as const;

/** The workspace's run limits and how much of them is used. */
export async function GET(request: Request) {
  const gate = await requireWorkspace(request, 'read');
  if (!gate.ok) return gate.response;
  const workspaceId = gate.access.workspace.id;
  const limits = await workspaceRunLimits(db, workspaceId);
  const usage = await workspaceRunUsage(db, workspaceId, new Date());
  return NextResponse.json({
    limits: {
      max_runs_per_day: limits.maxRunsPerDay,
      max_concurrent_runs: limits.maxConcurrentRuns,
      monthly_budget_usd: limits.monthlyBudgetUsd,
    },
    usage: {
      runs_last_24h: usage.runsLastDay,
      running_now: usage.runningNow,
      spent_this_month_usd: Math.round(usage.spentThisMonthUsd * 100) / 100,
    },
  });
}

/**
 * Platform admins set a workspace's limits; null puts a limit back to the default. Workspace admins cannot raise
 * their own limits: the budget is the platform's.
 */
export async function PATCH(request: Request) {
  const gate = await requireWorkspace(request, 'manage');
  if (!gate.ok) return gate.response;
  if (!gate.access.isPlatformAdmin) {
    return NextResponse.json({ error: 'Only platform admins can change limits' }, { status: 403 });
  }
  const bodyRes = await parseJsonBody(request);
  if (!bodyRes.ok) return bodyRes.response;
  const body = isPlainObject(bodyRes.data) ? bodyRes.data : {};

  const updates: Partial<Record<(typeof FIELDS)[keyof typeof FIELDS], number | null>> = {};
  for (const [field, column] of Object.entries(FIELDS)) {
    if (!(field in body)) continue;
    const value = body[field];
    const whole = column !== 'monthlyBudgetUsd';
    const ok = value === null || (typeof value === 'number' && value >= 0 && value <= 1_000_000 && (!whole || Number.isInteger(value)));
    if (!ok) {
      return NextResponse.json({ error: `${field} must be ${whole ? 'a whole number' : 'a number'} of 0 or more, or null` }, { status: 400 });
    }
    updates[column] = value as number | null;
  }
  if (Object.keys(updates).length === 0) {
    return NextResponse.json({ error: `Send at least one of ${Object.keys(FIELDS).join(', ')}` }, { status: 400 });
  }

  await db.transaction(async (tx) => {
    await tx.update(schema.workspaces).set(updates).where(eq(schema.workspaces.id, gate.access.workspace.id));
    await audit(tx, gate.access, request, {
      action: 'workspace.limits_update',
      targetType: 'workspace',
      targetId: gate.access.workspace.id,
      metadata: { ...updates },
    });
  });
  return GET(request);
}

export const dynamic = 'force-dynamic';
