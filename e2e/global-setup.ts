import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import bcryptjs from 'bcryptjs';
import pg from 'pg';
import { ADMIN, MEMBER, ROOT, appEnv } from './env';

/** Wipe the throwaway database, apply every migration like the deploy script does, and seed two users. */
async function resetDatabase() {
  const client = new pg.Client({ connectionString: appEnv.DATABASE_URL });
  await client.connect();
  try {
    await client.query('drop schema if exists public cascade; drop schema if exists pgboss cascade; create schema public;');
    const dir = path.join(ROOT, 'packages/core/drizzle');
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      await client.query(fs.readFileSync(path.join(dir, file), 'utf8'));
    }
    for (const [user, role] of [[ADMIN, 'admin'], [MEMBER, 'member']] as const) {
      await client.query('insert into users (email, name, password_hash, role) values ($1, $2, $3, $4)', [
        user.email,
        user.name,
        await bcryptjs.hash(user.password, 4),
        role,
      ]);
    }
  } finally {
    await client.end();
  }
}

function startWorker(): Promise<ChildProcess> {
  const worker = spawn(path.join(ROOT, 'node_modules/.bin/tsx'), ['packages/worker/src/index.ts'], {
    cwd: ROOT,
    env: { ...process.env, ...appEnv, PATH: `${path.join(ROOT, 'e2e/bin')}${path.delimiter}${process.env.PATH}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = fs.createWriteStream(path.join(ROOT, 'test-results', 'worker.log'));
  worker.stdout!.pipe(log);
  worker.stderr!.pipe(log);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Worker did not start within 30s (see test-results/worker.log)')), 30_000);
    worker.stdout!.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('Schedule tick registered')) {
        clearTimeout(timer);
        resolve(worker);
      }
    });
    worker.on('exit', (code) => reject(new Error(`Worker exited with code ${code} (see test-results/worker.log)`)));
  });
}

export default async function globalSetup() {
  // The human-owned guard: refuse anything but a local *_test database.
  const guard = (await import(path.join(ROOT, 'test-guard.mjs'))) as { default: () => void };
  process.env.DATABASE_URL = appEnv.DATABASE_URL;
  guard.default();

  fs.mkdirSync(path.join(ROOT, 'test-results'), { recursive: true });
  fs.mkdirSync(appEnv.QUALYX_SCREENSHOTS_DIR, { recursive: true });
  await resetDatabase();
  const worker = await startWorker();

  // Playwright runs the returned function as the global teardown.
  return async () => {
    if (worker.exitCode !== null) return;
    worker.kill('SIGTERM');
    await new Promise((resolve) => worker.once('exit', resolve));
  };
}
