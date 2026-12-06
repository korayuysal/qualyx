import { defineConfig, devices } from '@playwright/test';
import { BASE_URL, WEB_PORT, appEnv } from './e2e/env';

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
    command: `npm run build -w web && npm run start -w web -- -p ${WEB_PORT}`,
    url: `${BASE_URL}/api/health`,
    env: appEnv,
    timeout: 300_000,
    reuseExistingServer: !process.env.CI,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
