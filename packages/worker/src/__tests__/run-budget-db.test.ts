import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq } from 'drizzle-orm';
import type { Job } from 'pg-boss';
import { schema, DEFAULT_WORKSPACE_ID, type TestResult } from '@qualyx/core';

let testDb: ReturnType<typeof drizzle<typeof schema>>;

// What the stand-in Executor does in the current test.
const script = { costPerTest: 0.6, failAfterFirst: false, cancelAfterFirst: false };

vi.mock('@qualyx/core', async (importOriginal) => {
  const core = await importOriginal<typeof import('@qualyx/core')>();
  type Refusal = { code: string; message: string } | null;
  class FakeExecutor {
    private spent: number | undefined;
    constructor(
      private config: { apps: Array<{ name: string; rules: Array<{ id: string; name: string; severity: TestResult['severity'] }> }> },
      private options: {
        beforeTest?: () => Promise<Refusal>;
        onCostUpdate?: (total: number) => Promise<void>;
        callbacks?: { onTestComplete?: (r: TestResult) => Promise<void> };
      },
    ) {}
    get costUsd() {
      return this.spent;
    }
    async run() {
      const app = this.config.apps[0];
      const results: TestResult[] = [];
      let stop: Refusal = null;
      for (const [i, rule] of app.rules.entries()) {
        stop ??= (await this.options.beforeTest?.()) ?? null;
        const now = new Date().toISOString();
        const base = {
          ruleId: rule.id, ruleName: rule.name, appName: app.name, severity: rule.severity,
          startedAt: now, completedAt: now, steps: [], validations: [], retryCount: 0,
        };
        const result: TestResult = stop
          ? { ...base, status: 'skipped', duration: 0, error: `[${stop.code}] ${stop.message}` }
          : { ...base, status: 'passed', duration: 1, costUsd: script.costPerTest };
        if (!stop) {
          this.spent = Math.round(((this.spent ?? 0) + script.costPerTest) * 1e6) / 1e6;
          await this.options.onCostUpdate?.(this.spent);
          if (script.cancelAfterFirst && i === 0) {
            await testDb.update(schema.runs).set({ status: 'cancelled' }).where(eq(schema.runs.status, 'running'));
          }
        }
        results.push(result);
        await this.options.callbacks?.onTestComplete?.(result);
        if (script.failAfterFirst && i === 0) throw new Error('Claude crashed');
      }
      const now = new Date().toISOString();
      return {
        runId: 'r', startedAt: now, completedAt: now, duration: 1,
        totalTests: results.length,
        passed: results.filter((r) => r.status === 'passed').length,
        failed: 0,
        skipped: results.filter((r) => r.status === 'skipped').length,
        results, environment: 'test', costUsd: this.spent,
      };
    }
  }
  return { ...core, getDb: () => testDb, Executor: FakeExecutor };
});

process.env.QUALYX_SCREENSHOTS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'qualyx-shots-'));
const { handleRunScenario, saveRunCost } = await import('../handler.js');

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../core/drizzle');

const YAML = [
  'organization: {name: Org}',
  'apps:',
  '  - name: shop',
  '    url: https://shop.example.com',
  '    rules:',
  '      - {id: one, name: One, severity: high, steps: ["Open the page"]}',
  '      - {id: two, name: Two, severity: high, steps: ["Open the page"]}',
  '      - {id: three, name: Three, severity: high, steps: ["Open the page"]}',
].join('\n');

async function freshDatabase() {
  const client = new PGlite();
  for (const file of fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    await client.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
  }
  return drizzle(client, { schema });
}

async function runScenario() {
  const [scenario] = await testDb
    .insert(schema.scenarios)
    .values({ workspaceId: DEFAULT_WORKSPACE_ID, name: 'Checkout', yamlContent: YAML })
    .returning();
  const [run] = await testDb.insert(schema.runs).values({ workspaceId: scenario.workspaceId, scenarioId: scenario.id }).returning();
  await handleRunScenario([{ id: run.id, data: { runId: run.id, scenarioId: scenario.id } } as Job<never>]);
  const [saved] = await testDb.select().from(schema.runs).where(eq(schema.runs.id, run.id));
  const rows = await testDb.select().from(schema.testResults).where(eq(schema.testResults.runId, run.id));
  return { run: saved, rows };
}

describe('worker run budget, against Postgres', () => {
  beforeEach(async () => {
    testDb = await freshDatabase();
    script.costPerTest = 0.6;
    script.failAfterFirst = false;
    script.cancelAfterFirst = false;
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.QUALYX_MONTHLY_BUDGET_USD;
    vi.restoreAllMocks();
  });

  it('skips the remaining tests once the workspace budget is used', async () => {
    await testDb.update(schema.workspaces).set({ monthlyBudgetUsd: 1 }).where(eq(schema.workspaces.id, DEFAULT_WORKSPACE_ID));

    const { run, rows } = await runScenario();

    const byRule = Object.fromEntries(rows.map((r) => [r.ruleId, r]));
    expect([byRule.one.status, byRule.two.status, byRule.three.status]).toEqual(['passed', 'passed', 'skipped']);
    expect(byRule.three.error).toMatch(/^\[monthly_budget\]/);
    expect(run.costUsd).toBeCloseTo(1.2);
    expect(run.skipped).toBe(1);
    expect(run.status).toBe('completed');
  });

  it('skips the remaining tests once the platform budget is used', async () => {
    process.env.QUALYX_MONTHLY_BUDGET_USD = '1';

    const { run, rows } = await runScenario();

    expect(rows.filter((r) => r.status === 'skipped')).toHaveLength(1);
    expect(rows.find((r) => r.status === 'skipped')?.error).toMatch(/^\[platform_budget\]/);
    expect(run.costUsd).toBeCloseTo(1.2);
  });

  it('keeps the cost of a run that failed', async () => {
    script.costPerTest = 0.4;
    script.failAfterFirst = true;

    const { run } = await runScenario();

    expect(run.status).toBe('failed');
    expect(run.costUsd).toBeCloseTo(0.4);
  });

  it('keeps the cost of a run that was cancelled', async () => {
    script.costPerTest = 0.3;
    script.cancelAfterFirst = true;

    const { run } = await runScenario();

    expect(run.status).toBe('cancelled');
    expect(run.costUsd).toBeCloseTo(0.3);
  });

  it('never lowers the saved cost', async () => {
    const [run] = await testDb.insert(schema.runs).values({ workspaceId: DEFAULT_WORKSPACE_ID }).returning();

    await saveRunCost(testDb as never, run.id, 0.5);
    await saveRunCost(testDb as never, run.id, 0.3);

    const [saved] = await testDb.select().from(schema.runs).where(eq(schema.runs.id, run.id));
    expect(saved.costUsd).toBe(0.5);
  });
});
