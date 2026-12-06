import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, appEnv } from './env';
import { startOidcProvider } from './oidc-provider';

async function stopWorker(worker: ChildProcess) {
  if (worker.exitCode !== null || worker.signalCode !== null) return;
  const exited = new Promise((resolve) => worker.once('exit', resolve));
  worker.kill('SIGTERM');
  const timer = setTimeout(() => worker.kill('SIGKILL'), 10_000); // pg-boss waits for an active job otherwise
  await exited;
  clearTimeout(timer);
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
    let output = '';
    const fail = async (message: string) => {
      clearTimeout(timer);
      await stopWorker(worker);
      reject(new Error(`${message} (see test-results/worker.log)`));
    };
    const timer = setTimeout(() => void fail('Worker did not start within 30s'), 30_000);
    worker.stdout!.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes('Schedule tick registered')) {
        clearTimeout(timer);
        resolve(worker);
      }
    });
    worker.once('exit', (code) => void fail(`Worker exited with code ${code}`));
  });
}

export default async function globalSetup() {
  fs.mkdirSync(path.join(ROOT, 'test-results'), { recursive: true });
  fs.mkdirSync(appEnv.QUALYX_SCREENSHOTS_DIR, { recursive: true });
  const idp = await startOidcProvider();
  const worker = await startWorker();

  // Playwright runs the returned function as the global teardown.
  return async () => {
    await stopWorker(worker);
    await new Promise((resolve) => idp.close(resolve));
  };
}
