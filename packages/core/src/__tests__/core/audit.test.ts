import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { asc, eq } from 'drizzle-orm';
import * as schema from '../../db/schema.js';
import { DEFAULT_WORKSPACE_ID } from '../../workspaces.js';
import { changedFields, pruneAuditEvents, recordAudit, setAuditActor } from '../../audit.js';
import type { QualyxPgDatabase } from '../../password-reset.js';

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle');
const WS = DEFAULT_WORKSPACE_ID;

let client: PGlite;
let db: QualyxPgDatabase;

async function migrate(upTo = 'zzzz') {
  client = new PGlite();
  for (const f of fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql') && f < upTo).sort()) {
    await client.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));
  }
  db = drizzle(client, { schema }) as unknown as QualyxPgDatabase;
}

async function events() {
  return db.select().from(schema.auditEvents).orderBy(asc(schema.auditEvents.createdAt), asc(schema.auditEvents.action));
}

async function addUser(email = 'ana@example.com') {
  const [u] = await db.insert(schema.users).values({ email, name: 'Ana', passwordHash: 'x' }).returning();
  return u;
}

async function addScenario() {
  const [s] = await db
    .insert(schema.scenarios)
    .values({ workspaceId: WS, name: 'Checkout', prompt: 'p', url: 'https://shop.example.com' })
    .returning();
  return s;
}

describe('run audit trigger', () => {
  beforeEach(() => migrate());

  it('names who started each run from the run row', async () => {
    const user = await addUser();
    const sc = await addScenario();
    const runs = await db
      .insert(schema.runs)
      .values([
        { workspaceId: WS, scenarioId: sc.id, triggeredBy: 'manual', triggeredByUser: user.id },
        { workspaceId: WS, scenarioId: sc.id, triggeredBy: 'schedule' },
        { workspaceId: WS, scenarioId: sc.id, triggeredBy: 'api' },
        { workspaceId: WS, scenarioId: sc.id, triggeredBy: 'manual' },
      ])
      .returning();

    const byRun = new Map((await events()).map((e) => [e.targetId, e]));
    expect(runs.map((r) => {
      const e = byRun.get(r.id)!;
      return [e.action, e.actorType, e.actorUserId, e.workspaceId, e.targetType];
    })).toEqual([
      ['run.started', 'user', user.id, WS, 'run'],
      ['run.started', 'schedule', null, WS, 'run'],
      ['run.started', 'api_key', null, WS, 'run'],
      ['run.started', 'system', null, WS, 'run'],
    ]);
    expect(byRun.get(runs[1].id)!.metadata).toEqual({ scenarioId: sc.id, triggeredBy: 'schedule' });
  });

  it('logs each status change once, by the system unless the transaction names someone', async () => {
    const user = await addUser();
    const sc = await addScenario();
    const [a] = await db.insert(schema.runs).values({ workspaceId: WS, scenarioId: sc.id }).returning();
    const [b] = await db.insert(schema.runs).values({ workspaceId: WS, scenarioId: sc.id }).returning();

    await db.update(schema.runs).set({ passed: 3, failed: 1, duration: 1200 }).where(eq(schema.runs.id, a.id));
    await db.update(schema.runs).set({ status: 'failed', passed: 3, failed: 1, duration: 1200 }).where(eq(schema.runs.id, a.id));
    await db.update(schema.runs).set({ status: 'failed' }).where(eq(schema.runs.id, a.id)); // no change
    await db.transaction(async (tx) => {
      await setAuditActor(tx, { type: 'user', userId: user.id, ip: '203.0.113.7' });
      await tx.update(schema.runs).set({ status: 'cancelled' }).where(eq(schema.runs.id, b.id));
    });
    // The actor is only for that transaction.
    await db.update(schema.runs).set({ status: 'completed' }).where(eq(schema.runs.id, b.id));

    // Statements this close together can share a timestamp, so compare without order.
    const changes = (await events()).filter((e) => e.action !== 'run.started');
    const summary = changes.map((e) => [e.targetId, e.action, e.actorType, e.actorUserId, e.ip]);
    expect(summary).toHaveLength(3);
    expect(summary).toEqual(expect.arrayContaining([
      [a.id, 'run.failed', 'system', null, null],
      [b.id, 'run.cancelled', 'user', user.id, '203.0.113.7'],
      [b.id, 'run.completed', 'system', null, null],
    ]));
    expect(changes.find((e) => e.action === 'run.failed')!.metadata).toEqual({
      scenarioId: sc.id, from: 'running', passed: 3, failed: 1, duration: 1200,
    });
  });

  it('logs password changes but not other user updates', async () => {
    const user = await addUser();
    await db.update(schema.users).set({ name: 'Ana B' }).where(eq(schema.users.id, user.id));
    await db.update(schema.users).set({ passwordHash: 'y' }).where(eq(schema.users.id, user.id));

    expect((await events()).map((e) => [e.action, e.actorUserId, e.workspaceId])).toEqual([
      ['user.password_changed', user.id, null],
    ]);
  });
});

describe('audit events are append-only', () => {
  beforeEach(() => migrate());

  it('refuses to change, truncate or delete events younger than a year', async () => {
    await recordAudit(db, { type: 'system' }, { workspaceId: WS, action: 'scenario.create' });
    await expect(db.update(schema.auditEvents).set({ action: 'x' })).rejects.toThrow();
    await expect(db.delete(schema.auditEvents)).rejects.toThrow();
    await expect(client.exec('TRUNCATE audit_events')).rejects.toThrow(/cannot be changed/);
    expect(await events()).toHaveLength(1);
  });

  it('prunes only events past 365 days', async () => {
    await client.exec(`
      INSERT INTO audit_events (actor_type, action, created_at) VALUES
        ('system', 'old', now() - interval '366 days'),
        ('system', 'edge', now() - interval '364 days'),
        ('system', 'new', now());
    `);

    expect(await pruneAuditEvents(db)).toBe(1);
    expect((await events()).map((e) => e.action).sort()).toEqual(['edge', 'new']);
    expect(await pruneAuditEvents(db)).toBe(0);
  });

  it('prunes in batches until nothing old is left', async () => {
    await client.exec(`
      INSERT INTO audit_events (actor_type, action, created_at)
      SELECT 'system', 'old', now() - interval '400 days' FROM generate_series(1, 7);
      INSERT INTO audit_events (actor_type, action) VALUES ('system', 'new');
    `);
    expect(await pruneAuditEvents(db, 3)).toBe(7);
    expect((await events()).map((e) => e.action)).toEqual(['new']);
  });
});

describe('recordAudit', () => {
  beforeEach(() => migrate());

  it('stores the actor, target and details, and commits or rolls back with the change', async () => {
    const user = await addUser();
    await recordAudit(db, { type: 'user', userId: user.id, ip: `198.51.100.1${'0'.repeat(80)}` }, {
      workspaceId: WS,
      action: 'scenario.update',
      targetType: 'scenario',
      targetId: 'abc',
      metadata: { changed: ['name'] },
    });
    await expect(
      db.transaction(async (tx) => {
        await recordAudit(tx, { type: 'api_key' }, { workspaceId: WS, action: 'scenario.delete' });
        throw new Error('change failed');
      }),
    ).rejects.toThrow('change failed');

    const rows = await events();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      workspaceId: WS,
      actorType: 'user',
      actorUserId: user.id,
      action: 'scenario.update',
      targetType: 'scenario',
      targetId: 'abc',
      metadata: { changed: ['name'] },
    });
    expect(rows[0].ip).toHaveLength(64);
  });

  it('refuses an unknown actor type', async () => {
    await expect(
      recordAudit(db, { type: 'robot' as 'system' }, { workspaceId: WS, action: 'x' }),
    ).rejects.toThrow();
  });
});

describe('changedFields', () => {
  it('lists the fields whose value differs, ignoring the given ones', () => {
    expect(
      changedFields(
        { name: 'A', enabled: true, steps: ['a'], updatedAt: 1, url: 'https://a.example' },
        { name: 'B', enabled: true, steps: ['a', 'b'], updatedAt: 2, url: undefined },
        ['updatedAt'],
      ),
    ).toEqual(['name', 'steps']);
  });
});

describe('migration 0006 on existing data', () => {
  it('adds the log without inventing events for old runs, and logs new ones', async () => {
    await migrate('0006');
    const sc = await addScenario();
    // Plain SQL: the query builder would name columns that later migrations add.
    await client.query('insert into runs (workspace_id, scenario_id) values ($1, $2)', [WS, sc.id]);
    for (const f of fs.readdirSync(MIGRATIONS_DIR).filter((f) => f >= '0006' && f.endsWith('.sql')).sort()) {
      await client.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));
    }
    expect(await events()).toEqual([]);

    await db.insert(schema.runs).values({ workspaceId: WS, scenarioId: sc.id });
    expect((await events()).map((e) => e.action)).toEqual(['run.started']);
  });
});
