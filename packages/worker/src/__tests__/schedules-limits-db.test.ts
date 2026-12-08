import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import type PgBoss from 'pg-boss';
import { schema, DEFAULT_WORKSPACE_ID } from '@qualyx/core';

let testDb: ReturnType<typeof drizzle<typeof schema>>;
vi.mock('@qualyx/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qualyx/core')>()),
  getDb: () => testDb,
}));

const { handleScheduleTick } = await import('../schedules.js');

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../core/drizzle');
const WS = DEFAULT_WORKSPACE_ID;

function fakeBoss() {
  const boss = {
    sent: [] as object[],
    async send(_name: string, data: object) {
      boss.sent.push(data);
      return 'job-1';
    },
    async createQueue() {},
  };
  return boss;
}

async function dueSchedule() {
  const [scenario] = await testDb
    .insert(schema.scenarios)
    .values({ workspaceId: WS, name: 'Home', prompt: 'Open the home page', url: 'https://www.blue-style.cz' })
    .returning();
  const [schedule] = await testDb
    .insert(schema.schedules)
    .values({ workspaceId: WS, scenarioId: scenario.id, cronExpression: '0 * * * *', nextRunAt: new Date(Date.now() - 1000) })
    .returning();
  return schedule;
}

beforeEach(async () => {
  const client = new PGlite();
  for (const file of fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    await client.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
  }
  testDb = drizzle(client, { schema });
});

describe('scheduled runs and workspace limits', () => {
  it('starts a due schedule when the workspace has room', async () => {
    await dueSchedule();
    const boss = fakeBoss();
    await handleScheduleTick(boss as unknown as PgBoss, [{ id: 't' } as PgBoss.Job<object>]);

    expect(await testDb.select().from(schema.runs)).toHaveLength(1);
    expect(boss.sent).toHaveLength(1);
  });

  it('skips the slot over a limit, logs why, and does not retry it next minute', async () => {
    const schedule = await dueSchedule();
    await testDb.update(schema.workspaces).set({ maxRunsPerDay: 0 }).where(eq(schema.workspaces.id, WS));
    const boss = fakeBoss();
    await handleScheduleTick(boss as unknown as PgBoss, [{ id: 't' } as PgBoss.Job<object>]);

    expect(await testDb.select().from(schema.runs)).toHaveLength(0);
    expect(boss.sent).toHaveLength(0);
    const [skip] = await testDb.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'schedule.skip'));
    expect(skip).toMatchObject({ actorType: 'schedule', targetId: schedule.id, metadata: { reason: 'daily_runs' } });
    const [after] = await testDb.select().from(schema.schedules).where(eq(schema.schedules.id, schedule.id));
    expect(after.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
  });
});
