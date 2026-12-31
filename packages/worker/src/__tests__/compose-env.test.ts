import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { parse } from 'yaml';

// The worker gets an explicit list of variables, not the whole .env: one missing here is silently unset in production.
const COMPOSE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../deploy/docker-compose.yml');

describe('worker service environment in deploy/docker-compose.yml', () => {
  const worker = parse(fs.readFileSync(COMPOSE, 'utf8')).services.worker;

  it('passes every variable the worker reads', () => {
    expect(Object.keys(worker.environment)).toEqual(
      expect.arrayContaining([
        'DATABASE_URL',
        'AUTH_SECRET',
        'QUALYX_ENCRYPTION_KEY',
        'APP_URL',
        'QUALYX_SCREENSHOTS_DIR',
        'ANTHROPIC_API_KEY',
        'QUALYX_MONTHLY_BUDGET_USD',
        'QUALYX_MAX_TEST_BUDGET_USD',
      ]),
    );
  });

  it('does not hand the worker the whole .env', () => {
    expect(worker.env_file).toBeUndefined();
  });
});
