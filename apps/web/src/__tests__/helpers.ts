import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { DEFAULT_WORKSPACE_ID, schema, type WorkspaceRole } from '@qualyx/core';
import type { db as AppDb } from '@/lib/db';

/**
 * Shared state behind the module mocks every web test file sets up:
 *   vi.mock('@/lib/db', async () => (await import('../helpers')).dbModule);
 *   vi.mock('@/lib/auth', async () => (await import('../helpers')).authModule);
 *   vi.mock('pg-boss', async () => (await import('../helpers')).pgBossModule);
 * Route handlers then run unchanged against a throwaway in-process Postgres with every migration applied.
 */
export const state: {
  db: typeof AppDb;
  session: { user: { id: string; email: string; name: string; role: string } } | null;
} = { db: undefined as unknown as typeof AppDb, session: null };

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../packages/core/drizzle');

// Migrations run once per test file; every test then starts from a copy of that database.
let migrated: Promise<File | Blob> | undefined;
let current: PGlite | undefined;

async function migratedSnapshot(): Promise<File | Blob> {
  const client = new PGlite();
  for (const file of fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    await client.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
  }
  const snapshot = await client.dumpDataDir('none');
  await client.close();
  return snapshot;
}

export async function freshDatabase(): Promise<typeof AppDb> {
  migrated ??= migratedSnapshot();
  await current?.close();
  current = new PGlite({ loadDataDir: await migrated });
  // Same query builder API as the app's node-postgres client.
  state.db = drizzle(current, { schema }) as unknown as typeof AppDb;
  state.session = null;
  boss.reset();
  return state.db;
}

export const dbModule = {
  get db() {
    return state.db;
  },
};

export const authModule = {
  auth: async () => state.session,
  handlers: {},
  signIn: async () => undefined,
  signOut: async () => undefined,
};

/** In-memory pg-boss: records queued jobs instead of talking to Postgres. */
export const boss = {
  queues: new Set<string>(),
  /** Events the app listens to; not reset, because the app keeps one instance. */
  listeners: new Set<string>(),
  sent: [] as Array<{ name: string; data: Record<string, unknown>; options: Record<string, unknown> }>,
  cancelled: [] as Array<{ name: string; id: string }>,
  failSend: false,
  reset() {
    this.queues.clear();
    this.sent = [];
    this.cancelled = [];
    this.failSend = false;
  },
};

class FakePgBoss {
  on(event: string) {
    boss.listeners.add(event);
  }
  async start() {
    return this;
  }
  async createQueue(name: string) {
    boss.queues.add(name);
  }
  async send(name: string, data: Record<string, unknown>, options: Record<string, unknown> = {}) {
    // Like pg-boss 10: a job for a queue that was never created is dropped.
    if (boss.failSend || !boss.queues.has(name)) return null;
    boss.sent.push({ name, data, options });
    return (options.id as string) ?? `job-${boss.sent.length}`;
  }
  async cancel(name: string, id: string) {
    boss.cancelled.push({ name, id });
  }
  async getJobById() {
    return null;
  }
}

export const pgBossModule = { PgBoss: FakePgBoss };

let userCounter = 0;

/** The workspace migration 0005 creates; test rows go here unless a test says otherwise. */
export const WS = DEFAULT_WORKSPACE_ID;

/**
 * Insert a user and make the next requests come from their session. Platform admins join the default
 * workspace as admin and members as editor, like the migration does, unless `workspaces` says otherwise.
 */
export async function signInAs(
  role: 'admin' | 'member' = 'member',
  workspaces: Record<string, WorkspaceRole> = { [WS]: role === 'admin' ? 'admin' : 'editor' },
) {
  userCounter++;
  const [user] = await state.db
    .insert(schema.users)
    .values({ email: `user${userCounter}@example.com`, name: `User ${userCounter}`, passwordHash: 'x', role })
    .returning();
  for (const [workspaceId, workspaceRole] of Object.entries(workspaces)) {
    await state.db.insert(schema.workspaceMembers).values({ workspaceId, userId: user.id, role: workspaceRole });
  }
  state.session = { user: { id: user.id, email: user.email, name: user.name, role } };
  return user;
}

/** Another workspace, for checking that nothing leaks across. */
export async function addWorkspace(name = 'Other team') {
  const [workspace] = await state.db
    .insert(schema.workspaces)
    .values({ name, slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-') })
    .returning();
  return workspace;
}

export function request(
  url: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Request {
  return new Request(new URL(url, 'http://localhost:3000'), {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: { 'content-type': 'application/json', ...init.headers },
    body: init.body === undefined ? undefined : typeof init.body === 'string' ? init.body : JSON.stringify(init.body),
  });
}

/** Next.js route context for dynamic segments. */
export function params<T extends Record<string, string>>(p: T) {
  return { params: Promise.resolve(p) };
}
