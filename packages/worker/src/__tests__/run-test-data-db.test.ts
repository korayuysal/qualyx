import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import type PgBoss from 'pg-boss';
import { schema, encryptSecret, generateTestData, DEFAULT_WORKSPACE_ID, type QualyxConfig, type TestResult } from '@qualyx/core';

// A real Postgres for the worker, and an Executor stand-in so no Claude process runs.
let testDb: ReturnType<typeof drizzle<typeof schema>>;
const executorConfigs: QualyxConfig[] = [];
const executorOptions: Array<{ screenshotDir?: string; blockPrivateNetwork?: boolean }> = [];

vi.mock('@qualyx/core', async (importOriginal) => {
  const core = await importOriginal<typeof import('@qualyx/core')>();
  class FakeExecutor {
    constructor(
      private config: QualyxConfig,
      private options: {
        callbacks?: { onTestComplete?: (r: TestResult) => Promise<void> };
        screenshotDir?: string;
        blockPrivateNetwork?: boolean;
      },
    ) {
      executorConfigs.push(config);
      executorOptions.push(options);
    }
    async run() {
      const app = this.config.apps[0];
      const rule = app.rules[0];
      const now = new Date().toISOString();
      const result: TestResult = {
        ruleId: rule.id,
        ruleName: rule.name,
        appName: app.name,
        status: 'passed',
        severity: rule.severity,
        startedAt: now,
        completedAt: now,
        duration: 1,
        steps: [],
        validations: [{ validation: 'Order confirmed', passed: false, skipped: true, details: 'Not checked' }],
        retryCount: 0,
        ...(rule.generate_test_data ? { testData: core.generateTestData({ seed: 'run:1', refDate: new Date('2026-12-06T10:00:00Z') }) } : {}),
      };
      await this.options.callbacks?.onTestComplete?.(result);
      return {
        runId: 'r', startedAt: now, completedAt: now, duration: 1,
        totalTests: 1, passed: 1, failed: 0, skipped: 0, results: [result], environment: 'test', costUsd: 0.42,
      };
    }
  }
  return { ...core, getDb: () => testDb, Executor: FakeExecutor };
});

process.env.QUALYX_SCREENSHOTS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'qualyx-shots-'));
const { handleRunScenario } = await import('../handler.js');

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../core/drizzle');

async function freshDatabase() {
  const client = new PGlite();
  for (const file of fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    await client.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
  }
  return drizzle(client, { schema });
}

async function connectInbox() {
  const [row] = await testDb
    .insert(schema.integrations)
    .values({ type: 'mailosaur', name: 'Inbox', configEncrypted: 'pending', workspaceId: DEFAULT_WORKSPACE_ID })
    .returning();
  await testDb
    .update(schema.integrations)
    .set({
      configEncrypted: encryptSecret(
        JSON.stringify({ api_key: 'key-123456', server_id: 'abcd1234' }),
        undefined,
        `${row.id}:mailosaur`,
      ),
    })
    .where(eq(schema.integrations.id, row.id));
}

async function runScenario(values: Partial<typeof schema.scenarios.$inferInsert>) {
  const [scenario] = await testDb
    .insert(schema.scenarios)
    .values({ workspaceId: DEFAULT_WORKSPACE_ID, name: 'Checkout', url: 'https://shop.example.com', prompt: 'Buy a shirt', ...values })
    .returning();
  const [run] = await testDb.insert(schema.runs).values({ workspaceId: scenario.workspaceId, scenarioId: scenario.id }).returning();
  await handleRunScenario([{ id: run.id, data: { runId: run.id, scenarioId: scenario.id } } as PgBoss.Job<never>]);
  return run.id;
}

describe('worker run with test data, against Postgres', () => {
  beforeEach(async () => {
    testDb = await freshDatabase();
    executorConfigs.length = 0;
    executorOptions.length = 0;
  });

  it('keeps the browser off private networks, saves screenshots in the run folder and stores the cost', async () => {
    const runId = await runScenario({});

    expect(executorOptions[0].blockPrivateNetwork).toBe(true);
    expect(executorOptions[0].screenshotDir).toBe(path.join(process.env.QUALYX_SCREENSHOTS_DIR as string, runId));
    const [run] = await testDb.select().from(schema.runs).where(eq(schema.runs.id, runId));
    expect((run.resultJson as { costUsd?: number }).costUsd).toBe(0.42);
    // The column the monthly budgets add up.
    expect(run.costUsd).toBe(0.42);
  });

  it('passes the switches to the run and stores the generated data with the result', async () => {
    await connectInbox();
    const runId = await runScenario({ testDataEnabled: true, paymentTestMode: true });

    const app = executorConfigs[0].apps[0];
    expect(app.rules[0].generate_test_data).toBe(true);
    expect(app.payment_test_mode).toBe(true);
    expect(executorConfigs[0].integrations?.mailosaur).toEqual({ api_key: 'key-123456', server_id: 'abcd1234' });

    const [row] = await testDb.select().from(schema.testResults).where(eq(schema.testResults.runId, runId));
    expect(row.testDataJson).toEqual(JSON.parse(JSON.stringify(generateTestData({ seed: 'run:1', refDate: new Date('2026-12-06T10:00:00Z') }))));
    expect(row.validationsJson).toEqual([
      { validation: 'Order confirmed', passed: false, skipped: true, details: 'Not checked' },
    ]);
    const [run] = await testDb.select().from(schema.runs).where(eq(schema.runs.id, runId));
    expect(run.status).toBe('completed');
  });

  it('does not fill YAML placeholders from the worker environment', async () => {
    process.env.WORKER_SECRET_FOR_TEST = 'postgres://qualyx_app:hunter2@db/qualyx';
    try {
      const yamlContent = [
        'organization: {name: Org}',
        'apps:',
        '  - name: shop',
        '    url: https://shop.example.com',
        '    rules:',
        '      - {id: leak, name: Leak, severity: high, steps: ["Type ${WORKER_SECRET_FOR_TEST} into search"]}',
      ].join('\n');
      await runScenario({ prompt: null, url: null, yamlContent });

      expect(executorConfigs[0].apps[0].rules[0].steps[0]).toBe('Type ${WORKER_SECRET_FOR_TEST} into search');
    } finally {
      delete process.env.WORKER_SECRET_FOR_TEST;
    }
  });

  it('keeps the inbox from runs that neither use test data nor mention email', async () => {
    await connectInbox();
    await runScenario({ prompt: 'Search for shirts and sort by price' });

    expect(executorConfigs[0].integrations?.mailosaur).toBeUndefined();
    expect(executorConfigs[0].apps[0].payment_test_mode).toBeFalsy();
  });

  it('gives the inbox to a run whose steps read an email', async () => {
    await connectInbox();
    await runScenario({ prompt: 'Reset the password and open the reset email' });

    expect(executorConfigs[0].integrations?.mailosaur?.server_id).toBe('abcd1234');
  });
});
