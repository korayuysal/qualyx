import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import { schema, encryptSecret, DEFAULT_WORKSPACE_ID } from '@qualyx/core';

let testDb: ReturnType<typeof drizzle<typeof schema>>;
vi.mock('@qualyx/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qualyx/core')>()),
  getDb: () => testDb,
}));

const { loadMailosaurIntegration } = await import('../handler.js');

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../core/drizzle');

async function freshDatabase() {
  const client = new PGlite();
  for (const file of fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    await client.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
  }
  return drizzle(client, { schema });
}

async function addMailosaur(
  name: string,
  serverId: string,
  opts: { enabled?: boolean; isDefault?: boolean; workspaceId?: string } = {},
) {
  const [row] = await testDb
    .insert(schema.integrations)
    .values({
      workspaceId: opts.workspaceId ?? DEFAULT_WORKSPACE_ID,
      type: 'mailosaur',
      name,
      configEncrypted: 'pending',
      enabled: opts.enabled ?? true,
      isDefault: opts.isDefault ?? false,
    })
    .returning();
  await testDb
    .update(schema.integrations)
    .set({
      configEncrypted: encryptSecret(
        JSON.stringify({ api_key: `key-${serverId}`, server_id: serverId }),
        undefined,
        `${row.id}:mailosaur`,
      ),
    })
    .where(eq(schema.integrations.id, row.id));
  return row;
}

describe('loadMailosaurIntegration against Postgres', () => {
  beforeEach(async () => {
    testDb = await freshDatabase();
  });

  it('returns nothing when no Mailosaur inbox is connected', async () => {
    expect(await loadMailosaurIntegration(DEFAULT_WORKSPACE_ID)).toBeUndefined();
  });

  it('decrypts the connected inbox', async () => {
    await addMailosaur('Inbox', 'abcd1234');
    expect(await loadMailosaurIntegration(DEFAULT_WORKSPACE_ID)).toEqual({ api_key: 'key-abcd1234', server_id: 'abcd1234' });
  });

  it('prefers the default inbox and ignores disabled ones', async () => {
    await addMailosaur('Off', 'off00001', { enabled: false, isDefault: true });
    await addMailosaur('Other', 'other001');
    await addMailosaur('Main', 'main0001', { isDefault: true });

    expect((await loadMailosaurIntegration(DEFAULT_WORKSPACE_ID))?.server_id).toBe('main0001');
  });

  it("never hands out another workspace's inbox", async () => {
    const [other] = await testDb.insert(schema.workspaces).values({ name: 'Other', slug: 'other' }).returning();
    await addMailosaur('Theirs', 'theirs01', { workspaceId: other.id, isDefault: true });

    expect(await loadMailosaurIntegration(DEFAULT_WORKSPACE_ID)).toBeUndefined();
    expect((await loadMailosaurIntegration(other.id))?.server_id).toBe('theirs01');
  });

  it('accepts the mailosaur type in the database', async () => {
    const row = await addMailosaur('Inbox', 'abcd1234');
    expect(row.type).toBe('mailosaur');
  });
});
