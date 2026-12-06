import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import { schema, encryptSecret, DEFAULT_WORKSPACE_ID } from '@qualyx/core';

// Run failure reports read through getDb() and hand channels to dispatchAllStoredIntegrations: record what it gets.
let testDb: ReturnType<typeof drizzle<typeof schema>>;
const dispatched: string[][] = [];
vi.mock('@qualyx/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qualyx/core')>()),
  getDb: () => testDb,
  dispatchAllStoredIntegrations: async (records: Array<{ id: string; name: string; type: string }>) => {
    dispatched.push(records.map((r) => r.name));
    return records.map((r) => ({ integrationId: r.id, channelType: r.type, channelName: r.name, status: 'sent' }));
  },
}));

const { reportStoppedRun } = await import('../handler.js');

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../core/drizzle');

async function freshDatabase() {
  const client = new PGlite();
  for (const file of fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    await client.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
  }
  return drizzle(client, { schema });
}

async function addChannel(workspaceId: string, name: string, isDefault = false) {
  const [row] = await testDb
    .insert(schema.integrations)
    .values({ workspaceId, type: 'webhook', name, isDefault, notifyOn: 'always', configEncrypted: 'pending' })
    .returning();
  await testDb
    .update(schema.integrations)
    .set({ configEncrypted: encryptSecret(JSON.stringify({ url: 'https://hooks.example.com/x' }), undefined, `${row.id}:webhook`) })
    .where(eq(schema.integrations.id, row.id));
  return row.id;
}

async function failedRun(channelIds: string[]) {
  const [scenario] = await testDb
    .insert(schema.scenarios)
    .values({
      workspaceId: DEFAULT_WORKSPACE_ID,
      name: 'Checkout',
      prompt: 'Buy a shirt',
      url: 'https://shop.example.com',
      notificationChannelIds: channelIds,
    })
    .returning();
  const [run] = await testDb
    .insert(schema.runs)
    .values({ workspaceId: DEFAULT_WORKSPACE_ID, scenarioId: scenario.id, status: 'failed' })
    .returning();
  return { runId: run.id, scenarioId: scenario.id };
}

describe('run notifications stay in the run workspace', () => {
  let otherWorkspace: string;

  beforeEach(async () => {
    testDb = await freshDatabase();
    dispatched.length = 0;
    const [other] = await testDb.insert(schema.workspaces).values({ name: 'Other', slug: 'other' }).returning();
    otherWorkspace = other.id;
  });

  it("drops another workspace's channel even when the scenario lists it", async () => {
    const mine = await addChannel(DEFAULT_WORKSPACE_ID, 'mine');
    const theirs = await addChannel(otherWorkspace, 'theirs');

    await reportStoppedRun(await failedRun([mine, theirs]), 'stopped');

    expect(dispatched).toEqual([['mine']]);
  });

  it("uses only this workspace's default channels", async () => {
    await addChannel(DEFAULT_WORKSPACE_ID, 'my default', true);
    await addChannel(otherWorkspace, 'their default', true);

    await reportStoppedRun(await failedRun([]), 'stopped');

    expect(dispatched).toEqual([['my default']]);
  });

  it('sends nothing when only other workspaces have channels', async () => {
    const theirs = await addChannel(otherWorkspace, 'theirs', true);

    await reportStoppedRun(await failedRun([theirs]), 'stopped');

    expect(dispatched).toEqual([]);
  });
});
