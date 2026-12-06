import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import {
  DEFAULT_WORKSPACE_ID,
  WORKSPACE_ROLES,
  isWorkspaceRole,
  roleAllows,
  workspaceSlug,
  type WorkspacePermission,
} from '../../workspaces.js';

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../drizzle');

describe('workspace roles', () => {
  it('gives each role its own permissions and everything below', () => {
    const permissions: WorkspacePermission[] = ['read', 'run', 'edit', 'manage'];
    const table = Object.fromEntries(
      WORKSPACE_ROLES.map((role) => [role, permissions.filter((p) => roleAllows(role, p))]),
    );
    expect(table).toEqual({
      admin: ['read', 'run', 'edit', 'manage'],
      editor: ['read', 'run', 'edit'],
      runner: ['read', 'run'],
      viewer: ['read'],
    });
  });

  it('recognises only the four roles', () => {
    expect(WORKSPACE_ROLES.every(isWorkspaceRole)).toBe(true);
    for (const value of ['owner', 'Admin', '', null, 3]) expect(isWorkspaceRole(value)).toBe(false);
  });
});

describe('workspaceSlug', () => {
  it('makes a URL-safe slug from a name', () => {
    expect(workspaceSlug('QA Team (EU)')).toBe('qa-team-eu');
    expect(workspaceSlug('  Çheckout  Ödeme ')).toBe('checkout-odeme');
    expect(workspaceSlug('!!!')).toBe('');
    const long = workspaceSlug('word '.repeat(30));
    expect(long.length).toBeLessThanOrEqual(48);
    expect(long).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
  });

  it('stays fast on long runs of separators', () => {
    const started = performance.now();
    expect(workspaceSlug(`${'-'.repeat(100_000)}a${'-'.repeat(100_000)}!`)).toBe('a');
    expect(workspaceSlug('-'.repeat(100_000))).toBe('');
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('migration 0005', () => {
  it('moves existing data and users into the Default workspace', async () => {
    const db = new PGlite();
    const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    const before = files.filter((f) => f < '0005');
    for (const f of before) await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));

    await db.exec(`
      INSERT INTO users (id, email, name, password_hash, role) VALUES
        ('10000000-0000-4000-8000-000000000001', 'admin@example.com', 'Admin', 'x', 'admin'),
        ('10000000-0000-4000-8000-000000000002', 'member@example.com', 'Member', 'x', 'member');
      INSERT INTO scenarios (id, name, prompt, url) VALUES ('20000000-0000-4000-8000-000000000001', 'S', 'p', 'https://a.example');
      INSERT INTO runs (scenario_id) VALUES ('20000000-0000-4000-8000-000000000001');
      INSERT INTO schedules (scenario_id, cron_expression) VALUES ('20000000-0000-4000-8000-000000000001', '0 9 * * *');
      INSERT INTO integrations (type, name, config_encrypted) VALUES ('webhook', 'W', 'x');
      INSERT INTO invite_codes (code) VALUES ('OLD-CODE');
    `);
    for (const f of files.filter((f) => f >= '0005')) await db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8'));

    for (const table of ['scenarios', 'runs', 'schedules', 'integrations', 'invite_codes']) {
      const { rows } = await db.query<{ workspace_id: string }>(`SELECT workspace_id FROM ${table}`);
      expect(rows, table).toEqual([{ workspace_id: DEFAULT_WORKSPACE_ID }]);
    }
    const { rows: members } = await db.query<{ email: string; role: string }>(
      `SELECT u.email, m.role FROM workspace_members m JOIN users u ON u.id = m.user_id
       WHERE m.workspace_id = $1 ORDER BY u.email`,
      [DEFAULT_WORKSPACE_ID],
    );
    expect(members).toEqual([
      { email: 'admin@example.com', role: 'admin' },
      { email: 'member@example.com', role: 'editor' },
    ]);
    const { rows: invites } = await db.query<{ role: string }>('SELECT role FROM invite_codes');
    expect(invites).toEqual([{ role: 'editor' }]);

    // Code from before this release keeps working: its inserts land in Default.
    await db.exec(`INSERT INTO runs (scenario_id) VALUES ('20000000-0000-4000-8000-000000000001')`);
    await db.exec(`INSERT INTO invite_codes (code) VALUES ('OLD-CODE-2')`);
    const { rows: late } = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM runs WHERE workspace_id = $1`,
      [DEFAULT_WORKSPACE_ID],
    );
    expect(late).toEqual([{ n: 2 }]);
    await expect(db.exec(`INSERT INTO scenarios (workspace_id, name, prompt, url) VALUES (NULL, 'T', 'p', 'https://a.example')`)).rejects.toThrow();
    await expect(
      db.exec(`INSERT INTO workspace_members (workspace_id, user_id, role)
               VALUES ('${DEFAULT_WORKSPACE_ID}', '10000000-0000-4000-8000-000000000001', 'owner')
               ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = 'owner'`),
    ).rejects.toThrow();
    await db.close();
  });
});
