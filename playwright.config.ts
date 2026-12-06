import { defineConfig, devices } from '@playwright/test';
import { BASE_URL, WEB_PORT, appEnv } from './e2e/env';
import { problems } from './test-guard.mjs';

// The human-owned test guard, before anything starts: the web server is launched ahead of globalSetup.
const unsafe: string[] = problems(appEnv);
if (unsafe.length > 0) {
  throw new Error(`Refusing to run E2E tests: they may only use throwaway local services.\n- ${unsafe.join('\n- ')}`);
}

// Browser E2E tests: the built web app and the real worker on the compose.e2e.yml database, with a stand-in
// `claude` CLI (e2e/bin/claude), so runs go through the whole queue without AI. Run with `npm run test:e2e`.
export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1, // one database for all tests
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  globalSetup: './e2e/global-setup.ts',
  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `npx tsx e2e/reset-db.ts && npm run build -w web && npm run start -w web -- -p ${WEB_PORT}`,
    url: `${BASE_URL}/api/health`,
    env: appEnv,
    timeout: 300_000,
    reuseExistingServer: false, // a server started elsewhere would run with its own, unchecked environment
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
