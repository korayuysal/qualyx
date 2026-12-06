import { test, expect } from '@playwright/test';
import pg from 'pg';
import { appEnv } from './env';

// The app's login (deploy/scripts/app-role.sql) must not be able to tamper with the audit log.
test('the app database login cannot turn off or change the audit log', async () => {
  const client = new pg.Client({ connectionString: appEnv.DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query<{ user: string; superuser: string }>(
      "select current_user as user, current_setting('is_superuser') as superuser",
    );
    expect(rows[0]).toEqual({ user: 'qualyx_app', superuser: 'off' });
    await client.query(
      "insert into audit_events (actor_type, action, target_type) values ('system', 'e2e.check', 'test')",
    );
    for (const sql of [
      'alter table audit_events disable trigger all',
      'drop trigger audit_events_no_change on audit_events',
      'drop table audit_events',
      "update audit_events set action = 'changed' where action = 'e2e.check'",
      'truncate audit_events',
      'alter table runs disable trigger all',
      'create table public.sneaky (id int)',
    ]) {
      await expect(client.query(sql), sql).rejects.toThrow(/must be owner|permission denied/);
    }
    // Recent rows cannot be deleted either (the guard trigger).
    await expect(client.query("delete from audit_events where action = 'e2e.check'")).rejects.toThrow();
  } finally {
    await client.end();
  }
});
