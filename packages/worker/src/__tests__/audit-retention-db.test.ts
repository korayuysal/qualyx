import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { schema } from '@qualyx/core';

let client: PGlite;
let testDb: ReturnType<typeof drizzle<typeof schema>>;
vi.mock('@qualyx/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qualyx/core')>()),
  getDb: () => testDb,
}));

const { handleAuditRetention, ensureAuditRetention, JOB_AUDIT_RETENTION } = await import('../audit-retention.js');

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../core/drizzle');

describe('audit retention job', () => {
  beforeEach(async () => {
    client = new PGlite();
    for (const file of fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
      await client.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
    }
    testDb = drizzle(client, { schema });
  });

  it('deletes events older than a year and keeps the rest', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await client.exec(`
      INSERT INTO audit_events (actor_type, action, created_at) VALUES
        ('system', 'old', now() - interval '400 days'),
        ('system', 'recent', now() - interval '300 days');
    `);
    await handleAuditRetention();
    const rows = await testDb.select({ action: schema.auditEvents.action }).from(schema.auditEvents);
    expect(rows).toEqual([{ action: 'recent' }]);
  });

  it('is scheduled once a day', async () => {
    const boss = {
      createQueue: vi.fn(async () => undefined),
      updateQueue: vi.fn(async () => undefined),
      schedule: vi.fn(async () => undefined),
    };
    await ensureAuditRetention(boss as never);
    // Without retryLimit 0 pg-boss would retry a failed run twice.
    const options = expect.objectContaining({ retryLimit: 0 });
    expect(boss.createQueue).toHaveBeenCalledWith(JOB_AUDIT_RETENTION, options);
    expect(boss.updateQueue).toHaveBeenCalledWith(JOB_AUDIT_RETENTION, options);
    expect(boss.schedule).toHaveBeenCalledWith(JOB_AUDIT_RETENTION, '30 3 * * *');
  });
});
