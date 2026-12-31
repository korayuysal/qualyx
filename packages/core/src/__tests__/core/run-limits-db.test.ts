import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import * as schema from '../../db/schema.js';
import { DEFAULT_WORKSPACE_ID } from '../../workspaces.js';
import { checkBudgetLimits, checkRunLimits, workspaceRunLimits, workspaceRunUsage } from '../../run-limits.js';

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle');
const NOW = new Date('2026-12-07T12:00:00Z');
const HOUR = 3_600_000;
const WS = DEFAULT_WORKSPACE_ID;

let db: ReturnType<typeof drizzle<typeof schema>>;
let other: string;

async function addRun(workspaceId: string, hoursAgo: number, extra: Partial<typeof schema.runs.$inferInsert> = {}) {
  await db.insert(schema.runs).values({
    workspaceId,
    status: 'completed',
    startedAt: new Date(NOW.getTime() - hoursAgo * HOUR),
    ...extra,
  });
}

beforeEach(async () => {
  const client = new PGlite();
  for (const file of fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    await client.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
  }
  db = drizzle(client, { schema });
  [{ id: other }] = await db.insert(schema.workspaces).values({ name: 'Blue Style', slug: 'blue-style' }).returning();
});

describe('run limits against Postgres', () => {
  it('uses the defaults unless the workspace overrides them', async () => {
    expect(await workspaceRunLimits(db, WS)).toEqual({ maxRunsPerDay: 50, maxConcurrentRuns: 2, monthlyBudgetUsd: 20 });
    await db.update(schema.workspaces).set({ maxRunsPerDay: 5, monthlyBudgetUsd: 2.5 }).where(eq(schema.workspaces.id, WS));
    expect(await workspaceRunLimits(db, WS)).toEqual({ maxRunsPerDay: 5, maxConcurrentRuns: 2, monthlyBudgetUsd: 2.5 });
  });

  it('counts the last 24 hours, running runs and this month’s spend, per workspace', async () => {
    await addRun(WS, 1, { status: 'running' });
    await addRun(WS, 23, { costUsd: 0.4 });
    await addRun(WS, 25, { costUsd: 1.1 }); // outside the day, inside the month
    await addRun(WS, 24 * 10, { costUsd: 9 }); // last month
    await addRun(other, 2, { costUsd: 3, status: 'running' });

    const usage = await workspaceRunUsage(db, WS, NOW);
    expect(usage.runsLastDay).toBe(2);
    expect(usage.oldestRunLastDay?.toISOString()).toBe(new Date(NOW.getTime() - 23 * HOUR).toISOString());
    expect(usage.runningNow).toBe(1);
    expect(usage.spentThisMonthUsd).toBeCloseTo(1.5);
    expect(usage.platformSpentThisMonthUsd).toBeCloseTo(4.5);
  });

  it('refuses inside a transaction and lets other workspaces run', async () => {
    await db.update(schema.workspaces).set({ maxConcurrentRuns: 1 }).where(eq(schema.workspaces.id, WS));
    await addRun(WS, 0.1, { status: 'running' });

    const refused = await db.transaction((tx) => checkRunLimits(tx, WS, NOW, null));
    expect(refused?.code).toBe('concurrent_runs');
    expect(await db.transaction((tx) => checkRunLimits(tx, other, NOW, null))).toBeNull();
  });

  it('counts the partial cost of a running run toward the budget, and ignores the other limits', async () => {
    await db.update(schema.workspaces).set({ monthlyBudgetUsd: 1, maxConcurrentRuns: 1 }).where(eq(schema.workspaces.id, WS));
    await addRun(WS, 0.1, { status: 'running', costUsd: 0.6 });
    expect(await checkBudgetLimits(db, WS, NOW, null)).toBeNull();

    await db.update(schema.runs).set({ costUsd: 1.2 }).where(eq(schema.runs.workspaceId, WS));
    expect((await checkBudgetLimits(db, WS, NOW, null))?.code).toBe('monthly_budget');
  });

  it('stops everyone once the platform budget is spent', async () => {
    await addRun(other, 2, { costUsd: 95 });
    expect((await db.transaction((tx) => checkRunLimits(tx, WS, NOW, 95)))?.code).toBe('platform_budget');
    expect(await db.transaction((tx) => checkRunLimits(tx, WS, NOW, 100))).toBeNull();
  });
});
