import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { parse } from 'yaml';

// The worker gets an explicit list of settings (settings.json) and variables (docker-compose.yml), not the whole .env:
// one missing here is silently unset in production.
const DEPLOY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../deploy');

describe('worker service environment in deploy/', () => {
  const worker = parse(fs.readFileSync(path.join(DEPLOY, 'docker-compose.yml'), 'utf8')).services.worker;
  const settings = JSON.parse(fs.readFileSync(path.join(DEPLOY, 'settings.json'), 'utf8')).worker;

  it('passes every variable the worker reads', () => {
    expect([...Object.keys(worker.environment), ...settings.keys, ...settings.optional]).toEqual(
      expect.arrayContaining([
        'DATABASE_URL',
        'AUTH_SECRET',
        'QUALYX_ENCRYPTION_KEY',
        'APP_URL',
        'QUALYX_SCREENSHOTS_DIR',
        'ANTHROPIC_API_KEY',
        'QUALYX_MONTHLY_BUDGET_USD',
        'QUALYX_MAX_TEST_BUDGET_USD',
        'HEARTBEAT_URL',
      ]),
    );
  });

  it('does not hand the worker the whole .env', () => {
    expect(worker.env_file).toBeUndefined();
  });
});
