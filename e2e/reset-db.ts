import fs from 'node:fs';
import path from 'node:path';
import bcryptjs from 'bcryptjs';
import pg from 'pg';
import { ADMIN, APP_DB_PASSWORD, DEFAULT_WORKSPACE_ID, MEMBER, OWNER_DATABASE_URL, ROOT } from './env';

// Run by the Playwright webServer command before the app starts: the app signs in as qualyx_app, which this creates.
/**
 * Wipe the throwaway database, apply every migration and the app role like the deploy script does, and seed two
 * users.
 */
export async function resetDatabase() {
  const client = new pg.Client({ connectionString: OWNER_DATABASE_URL });
  await client.connect();
  try {
    await client.query('drop schema if exists public cascade; drop schema if exists pgboss cascade; drop schema if exists pgboss_v12 cascade; create schema public;');
    const dir = path.join(ROOT, 'packages/core/drizzle');
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      await client.query(fs.readFileSync(path.join(dir, file), 'utf8'));
    }
    await client.query(`set qualyx.app_password = '${APP_DB_PASSWORD}'`);
    await client.query(fs.readFileSync(path.join(ROOT, 'deploy/scripts/app-role.sql'), 'utf8'));
    // Like migration 0005 did for existing users: admins administer the Default workspace, members edit in it.
    for (const [user, role, workspaceRole] of [[ADMIN, 'admin', 'admin'], [MEMBER, 'member', 'editor']] as const) {
      const { rows } = await client.query<{ id: string }>(
        'insert into users (email, name, password_hash, role) values ($1, $2, $3, $4) returning id',
        [user.email, user.name, await bcryptjs.hash(user.password, 4), role],
      );
      await client.query('insert into workspace_members (workspace_id, user_id, role) values ($1, $2, $3)', [
        DEFAULT_WORKSPACE_ID,
        rows[0].id,
        workspaceRole,
      ]);
    }
  } finally {
    await client.end();
  }
}


await resetDatabase();
