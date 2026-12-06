import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Unit and integration tests for the web app: route handlers run against an in-process Postgres (see src/__tests__/helpers.ts).
export default defineConfig({
  resolve: {
    alias: { '@/': fileURLToPath(new URL('./src/', import.meta.url)) },
  },
  test: {
    root: fileURLToPath(new URL('.', import.meta.url)),
    globalSetup: [fileURLToPath(new URL('../../test-guard.mjs', import.meta.url))],
    include: ['src/__tests__/**/*.test.ts'],
    testTimeout: 30_000,
    // pg-boss is faked in tests; the URL only has to exist (and pass the test guard), nothing connects to it.
    env: { DATABASE_URL: 'postgres://qualyx@localhost:5432/qualyx_test' },
  },
});
