import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Executor } from '../../executor.js';
import { runClaude } from '../../claude-runner.js';
import type { QualyxConfig, App, Rule } from '../../types/index.js';

// Mock claude-runner
vi.mock('../../claude-runner.js', () => ({
  runClaude: vi.fn().mockResolvedValue({
    status: 'passed',
    steps: [],
    validations: [],
  }),
  isClaudeAvailable: vi.fn().mockResolvedValue(true),
}));

describe('Executor', () => {
  const mockApp: App = {
    name: 'test-app',
    url: 'https://test.com',
    rules: [
      {
        id: 'rule-1',
        name: 'Rule 1',
        severity: 'critical',
        steps: ['Step 1'],
        validations: ['Validation 1'],
      },
      {
        id: 'rule-2',
        name: 'Rule 2',
        severity: 'high',
        steps: ['Step 2'],
        validations: ['Validation 2'],
      },
      {
        id: 'rule-3',
        name: 'Rule 3',
        severity: 'medium',
        steps: ['Step 3'],
        validations: ['Validation 3'],
      },
    ],
  };

  const mockConfig: QualyxConfig = {
    organization: {
      name: 'Test Org',
      defaults: {
        timeout: 30000,
        retries: 1,
        headless: true,
      },
    },
    apps: [mockApp],
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('getTestsToRun', () => {
    it('should return all tests when no filters are specified', () => {
      const executor = new Executor(mockConfig, {});
      const preview = executor.getExecutionPreview();
      expect(preview).toHaveLength(3);
    });

    it('should filter by app name', () => {
      const executor = new Executor(mockConfig, { app: 'test-app' });
      const preview = executor.getExecutionPreview();
      expect(preview).toHaveLength(3);
      expect(preview.every(p => p.app === 'test-app')).toBe(true);
    });

    it('should filter by rule id', () => {
      const executor = new Executor(mockConfig, { rule: 'rule-1' });
      const preview = executor.getExecutionPreview();
      expect(preview).toHaveLength(1);
      expect(preview[0].rule).toBe('rule-1');
    });

    it('should return empty when app does not exist', () => {
      const executor = new Executor(mockConfig, { app: 'nonexistent' });
      const preview = executor.getExecutionPreview();
      expect(preview).toHaveLength(0);
    });
  });

  describe('getExecutionPreview', () => {
    it('should return preview with correct structure', () => {
      const executor = new Executor(mockConfig, {});
      const preview = executor.getExecutionPreview();

      expect(preview[0]).toHaveProperty('app');
      expect(preview[0]).toHaveProperty('rule');
      expect(preview[0]).toHaveProperty('severity');
      expect(preview[0]).toHaveProperty('steps');
      expect(preview[0]).toHaveProperty('prompt');
    });

    it('should include severity information', () => {
      const executor = new Executor(mockConfig, {});
      const preview = executor.getExecutionPreview();

      expect(preview[0].severity).toBe('critical');
      expect(preview[1].severity).toBe('high');
      expect(preview[2].severity).toBe('medium');
    });
  });

  describe('run with parallel option', () => {
    it('should run tests sequentially by default', async () => {
      const executor = new Executor(mockConfig, { dryRun: true });
      const result = await executor.run();

      expect(result.totalTests).toBe(3);
    });

    it('should respect maxParallel option', () => {
      const executor = new Executor(mockConfig, { parallel: true, maxParallel: 2 });
      // The maxParallel option is used internally
      expect(executor).toBeDefined();
    });

    it('keeps config order when two apps share a rule id', async () => {
      const rule = (name: string): Rule => ({
        id: 'login',
        name,
        severity: 'high',
        steps: ['Step'],
        validations: ['Validation'],
      });
      const cfg: QualyxConfig = {
        ...mockConfig,
        apps: [
          { name: 'app-a', url: 'https://a.test', rules: [rule('Login A')] },
          { name: 'app-b', url: 'https://b.test', rules: [rule('Login B')] },
        ],
      };
      const passed = { status: 'passed' as const, steps: [], validations: [] };
      // The first call (app-a) finishes after the second (app-b).
      vi.mocked(runClaude)
        .mockImplementationOnce(() => new Promise((r) => setTimeout(() => r(passed), 20)))
        .mockResolvedValueOnce(passed);

      const finished: string[] = [];
      const executor = new Executor(cfg, {
        parallel: true,
        maxParallel: 2,
        dryRun: true,
        callbacks: { onTestComplete: (r) => void finished.push(r.appName) },
      });
      const result = await executor.run();

      expect(finished).toEqual(['app-b', 'app-a']);
      expect(result.results.map((r) => r.appName)).toEqual(['app-a', 'app-b']);
    });
  });

  describe('callbacks', () => {
    it('should call onRunStart with total tests count', async () => {
      const onRunStart = vi.fn();
      const executor = new Executor(mockConfig, {
        dryRun: true,
        callbacks: { onRunStart },
      });

      await executor.run();

      expect(onRunStart).toHaveBeenCalledWith(3);
    });

    it('should call onRunComplete with result', async () => {
      const onRunComplete = vi.fn();
      const executor = new Executor(mockConfig, {
        dryRun: true,
        callbacks: { onRunComplete },
      });

      await executor.run();

      expect(onRunComplete).toHaveBeenCalled();
      const result = onRunComplete.mock.calls[0][0];
      expect(result).toHaveProperty('runId');
      expect(result).toHaveProperty('totalTests');
      expect(result).toHaveProperty('passed');
      expect(result).toHaveProperty('failed');
    });
  });

  describe('abort signal', () => {
    it('starts no test once the signal is aborted', async () => {
      const abort = new AbortController();
      abort.abort();
      const onTestStart = vi.fn();
      const executor = new Executor(mockConfig, { signal: abort.signal, callbacks: { onTestStart } });

      await expect(executor.run()).rejects.toThrow();
      expect(onTestStart).not.toHaveBeenCalled();
    });

    it('stops before the next test when aborted mid-run', async () => {
      const abort = new AbortController();
      const onTestStart = vi.fn();
      const executor = new Executor(mockConfig, {
        signal: abort.signal,
        callbacks: { onTestStart, onTestComplete: () => abort.abort() },
      });

      await expect(executor.run()).rejects.toThrow();
      expect(onTestStart).toHaveBeenCalledTimes(1);
    });
  });

  describe('generated test data', () => {
    const shopConfig = (generate: boolean, withMailosaur: boolean): QualyxConfig => ({
      organization: { name: 'Shop' },
      apps: [
        {
          name: 'shop',
          url: 'https://shop.example.com',
          locale: 'cs',
          rules: [{ id: 'checkout', name: 'Checkout', severity: 'high', steps: ['Buy'], generate_test_data: generate }],
        },
      ],
      ...(withMailosaur ? { integrations: { mailosaur: { api_key: 'k', server_id: 'abcd1234' } } } : {}),
    });

    it('gives the test generated data and records it on the result', async () => {
      const result = await new Executor(shopConfig(true, true), { dryRun: true }).run();
      const testData = result.results[0].testData;

      expect(testData?.locale).toBe('cs');
      expect(testData?.seed).toBe(`${result.runId}:shop:checkout:0`);
      expect(testData?.customer.email).toMatch(/@abcd1234\.mailosaur\.net$/);
    });

    it('gives no data when the rule does not ask for it', async () => {
      const result = await new Executor(shopConfig(false, true), { dryRun: true }).run();
      expect(result.results[0].testData).toBeUndefined();
    });

    it('gives each run of the same executor new data', async () => {
      const executor = new Executor(shopConfig(true, false), { dryRun: true });
      const first = await executor.run();
      const second = await executor.run();
      expect(second.runId).not.toBe(first.runId);
      expect(second.results[0].testData?.customer.email).not.toBe(first.results[0].testData?.customer.email);
    });

    it('gives a retry new people, since the failed attempt may have used the first ones', async () => {
      vi.mocked(runClaude)
        .mockResolvedValueOnce({ status: 'failed', steps: [], validations: [], error: 'Timeout waiting for page' })
        .mockResolvedValueOnce({ status: 'passed', steps: [], validations: [] });

      const result = await new Executor(shopConfig(true, false), { retries: 1 }).run();

      const prompts = vi.mocked(runClaude).mock.calls.map(([prompt]) => prompt);
      const firstEmail = /- Email: (\S+@example\.com)/.exec(prompts[0])?.[1];
      expect(firstEmail).toBeDefined();
      expect(prompts[1]).not.toContain(firstEmail);
      expect(result.results[0].testData?.seed).toBe(`${result.runId}:shop:checkout:1`);
    });

    it('gives Claude the Mailosaur key in its environment, not the prompt, and redacts it from results', async () => {
      const apiKey = 'msk-secret-123456';
      const basic = Buffer.from(`${apiKey}:`).toString('base64');
      vi.mocked(runClaude).mockResolvedValueOnce({
        status: 'failed',
        steps: [
          { step: `curl -u ${apiKey}: ...`, status: 'failed', timestamp: '', duration: 0, error: `Authorization: Basic ${basic}` },
        ],
        validations: [],
        error: `leaked ${apiKey}`,
      });
      const config = shopConfig(true, false);
      config.integrations = { mailosaur: { api_key: apiKey, server_id: 'abcd1234' } };

      const result = await new Executor(config, { retries: 0 }).run();

      const [prompt, options] = vi.mocked(runClaude).mock.calls[0];
      expect(prompt).not.toContain(apiKey);
      expect(prompt).toContain('mcp__mailosaur__search_messages');
      expect(options?.env).toEqual({ MAILOSAUR_API_KEY: apiKey, MAILOSAUR_SERVER_ID: 'abcd1234' });
      const stored = JSON.stringify(result.results[0]);
      expect(stored).not.toContain(apiKey);
      expect(stored).not.toContain(basic);
      expect(result.results[0].error).toBe('leaked [redacted]');
    });
  });

  describe('metrics', () => {
    const base = { status: 'passed' as const, steps: [], validations: [] };

    it('keeps the metrics on the result and passes them to onTestComplete', async () => {
      const metrics = { pageLoadTime: 1200, totalRequestCount: 45 };
      vi.mocked(runClaude).mockResolvedValueOnce({ ...base, metrics });
      const onTestComplete = vi.fn();

      const result = await new Executor(mockConfig, {
        retries: 0,
        rule: 'rule-1',
        collectMetrics: true,
        callbacks: { onTestComplete },
      }).run();

      expect(result.results[0].metrics).toEqual(metrics);
      expect(onTestComplete.mock.calls[0][0].metrics).toEqual(metrics);
      expect(vi.mocked(runClaude).mock.calls[0][0]).toContain('performanceMetrics');
    });

    it('keeps the metrics of the final attempt', async () => {
      vi.mocked(runClaude)
        .mockResolvedValueOnce({ status: 'failed', steps: [], validations: [], error: 'Timeout waiting for page', metrics: { pageLoadTime: 9000 } })
        .mockResolvedValueOnce({ ...base, metrics: { pageLoadTime: 700 } });

      const result = await new Executor(mockConfig, { retries: 1, rule: 'rule-1', collectMetrics: true }).run();

      expect(result.results[0].metrics).toEqual({ pageLoadTime: 700 });
    });

    it('leaves the field out when there are no metrics', async () => {
      vi.mocked(runClaude).mockResolvedValueOnce(base);
      const result = await new Executor(mockConfig, { retries: 0, rule: 'rule-1' }).run();
      expect('metrics' in result.results[0]).toBe(false);
    });
  });

  describe('cost', () => {
    const ok = (costUsd?: number) => ({ status: 'passed' as const, steps: [], validations: [], ...(costUsd !== undefined ? { costUsd } : {}) });

    it('sums cost over retries for a test and over tests for the run', async () => {
      vi.mocked(runClaude)
        .mockResolvedValueOnce({ status: 'failed', steps: [], validations: [], error: 'Timeout waiting for page', costUsd: 0.1 })
        .mockResolvedValueOnce(ok(0.2))
        .mockResolvedValueOnce(ok(0.05))
        .mockResolvedValueOnce(ok());

      const result = await new Executor(mockConfig, { retries: 1 }).run();

      expect(result.results.map((r) => r.costUsd)).toEqual([0.3, 0.05, undefined]);
      expect(result.costUsd).toBe(0.35);
    });

    it('counts app setup in the run cost', async () => {
      vi.mocked(runClaude).mockResolvedValueOnce(ok(0.5)).mockResolvedValueOnce(ok(0.25));
      const config: QualyxConfig = {
        organization: { name: 'Org' },
        apps: [{ ...mockApp, setup: ['Accept cookies'], rules: [mockApp.rules[0]] }],
      };

      const result = await new Executor(config, { retries: 0 }).run();

      expect(result.results[0].costUsd).toBe(0.25);
      expect(result.costUsd).toBe(0.75);
    });

    it('does not retry a budget stop and keeps its cost', async () => {
      vi.mocked(runClaude).mockClear();
      vi.mocked(runClaude).mockResolvedValueOnce({
        status: 'failed',
        steps: [],
        validations: [],
        budgetExceeded: true,
        error: 'Budget exceeded: Claude stopped after spending $1.52 (QUALYX_MAX_TEST_BUDGET_USD).',
        costUsd: 1.52,
      });
      const config: QualyxConfig = {
        organization: { name: 'Org' },
        apps: [{ ...mockApp, rules: [mockApp.rules[0]] }],
      };

      const result = await new Executor(config, { retries: 2 }).run();

      expect(vi.mocked(runClaude)).toHaveBeenCalledTimes(1);
      expect(result.results[0]).toMatchObject({ status: 'failed', retryCount: 0, costUsd: 1.52 });
      expect(result.results[0].error).toMatch(/budget exceeded/i);
    });

    it('reports no cost when Claude reported none', async () => {
      const result = await new Executor(mockConfig, { retries: 0 }).run();
      expect(result.costUsd).toBeUndefined();
      expect(result.results.every((r) => r.costUsd === undefined)).toBe(true);
    });

    it('reports the running total, setup included', async () => {
      vi.mocked(runClaude).mockResolvedValueOnce(ok(0.5)).mockResolvedValueOnce(ok(0.25));
      const config: QualyxConfig = {
        organization: { name: 'Org' },
        apps: [{ ...mockApp, setup: ['Accept cookies'], rules: [mockApp.rules[0]] }],
      };
      const totals: number[] = [];

      await new Executor(config, { retries: 0, onCostUpdate: (t) => void totals.push(t) }).run();

      expect(totals).toEqual([0.5, 0.75]);
    });

    it('keeps the cost when onTestComplete throws', async () => {
      vi.mocked(runClaude).mockResolvedValueOnce(ok(0.1)).mockResolvedValueOnce(ok(0.2));
      let completed = 0;
      const executor = new Executor(mockConfig, {
        retries: 0,
        callbacks: {
          onTestComplete: () => {
            if (++completed === 2) throw new Error('Run cancelled by user');
          },
        },
      });

      await expect(executor.run()).rejects.toThrow('Run cancelled by user');
      expect(executor.costUsd).toBe(0.3);
    });
  });

  describe('budget stop', () => {
    const stop = { code: 'monthly_budget', message: 'Budget used.' };
    const ok = { status: 'passed' as const, steps: [], validations: [], costUsd: 0.6 };

    for (const parallel of [false, true]) {
      it(`skips the remaining tests once beforeTest gives a reason (${parallel ? 'parallel' : 'sequential'})`, async () => {
        vi.mocked(runClaude).mockResolvedValue(ok);
        const beforeTest = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(stop);
        const onTestComplete = vi.fn();

        const result = await new Executor(mockConfig, {
          retries: 0,
          parallel,
          maxParallel: 1,
          beforeTest,
          callbacks: { onTestComplete },
        }).run();

        expect(result.results.map((r) => r.status)).toEqual(['passed', 'skipped', 'skipped']);
        expect(result.results[1].error).toBe('[monthly_budget] Budget used.');
        expect(runClaude).toHaveBeenCalledTimes(1);
        expect(beforeTest).toHaveBeenCalledTimes(2);
        expect(onTestComplete).toHaveBeenCalledTimes(3);
        expect(result.skipped).toBe(2);
      });
    }

    for (const parallel of [false, true]) {
      it(`does not run setup once stopped (${parallel ? 'parallel' : 'sequential'})`, async () => {
        const config: QualyxConfig = {
          organization: { name: 'Org' },
          apps: [{ ...mockApp, setup: ['Accept cookies'] }],
        };

        const result = await new Executor(config, { parallel, beforeTest: async () => stop }).run();

        expect(runClaude).not.toHaveBeenCalled();
        expect(result.results.every((r) => r.status === 'skipped')).toBe(true);
      });
    }
  });

  describe('setup failure', () => {
    const setupFailure = { status: 'failed' as const, steps: [], validations: [], error: 'Login button not found' };
    const twoRules = mockApp.rules.slice(0, 2);
    const configWith = (rules: Rule[], extra: Partial<QualyxConfig> = {}): QualyxConfig => ({
      organization: { name: 'Org' },
      apps: [{ ...mockApp, setup: ['Log in'], rules }],
      ...extra,
    });

    for (const parallel of [false, true]) {
      it(`fails every test of the app without running it (${parallel ? 'parallel' : 'sequential'})`, async () => {
        vi.mocked(runClaude).mockResolvedValueOnce(setupFailure);
        const onTestComplete = vi.fn();

        const result = await new Executor(configWith(twoRules), {
          retries: 0,
          parallel,
          maxParallel: 2,
          callbacks: { onTestComplete },
        }).run();

        expect(result).toMatchObject({ failed: 2, skipped: 0, passed: 0 });
        expect(result.results.every((r) => r.status === 'failed')).toBe(true);
        expect(result.results.every((r) => r.error === 'Setup failed: Login button not found')).toBe(true);
        expect(runClaude).toHaveBeenCalledTimes(1);
        expect(onTestComplete).toHaveBeenCalledTimes(2);
        expect(onTestComplete.mock.calls.every(([r]) => r.status === 'failed')).toBe(true);
      });
    }

    it('fails the tests when the setup call throws', async () => {
      vi.mocked(runClaude).mockRejectedValueOnce(new Error('spawn failed'));

      const result = await new Executor(configWith(twoRules), { retries: 0 }).run();

      expect(result.failed).toBe(2);
      expect(result.results[0].error).toBe('Setup failed: spawn failed');
    });

    it('still runs a rule that skips setup', async () => {
      vi.mocked(runClaude).mockResolvedValueOnce(setupFailure);
      const rules: Rule[] = [twoRules[0], { ...twoRules[1], skip_setup: true }];

      const result = await new Executor(configWith(rules), { retries: 0 }).run();

      expect(result.results.map((r) => r.status)).toEqual(['failed', 'passed']);
    });

    it('redacts the Mailosaur key from the setup error', async () => {
      const apiKey = 'mailosaur-secret-key';
      vi.mocked(runClaude).mockResolvedValueOnce({ ...setupFailure, error: `curl -u ${apiKey}: failed` });
      const config = configWith(twoRules, { integrations: { mailosaur: { api_key: apiKey, server_id: 'abc' } } } as never);

      const result = await new Executor(config, { retries: 0 }).run();

      expect(result.results[0].error).toBe('Setup failed: curl -u [redacted]: failed');
    });
  });

  it('passes the screenshot folder and private-network blocking to Claude', async () => {
    await new Executor(mockConfig, { retries: 0, screenshotDir: '/shots/run-1', blockPrivateNetwork: true }).run();

    const options = vi.mocked(runClaude).mock.calls[0][1];
    expect(options).toMatchObject({ screenshotDir: '/shots/run-1', blockPrivateNetwork: true });
  });

  describe('headless', () => {
    const withHeadless = (headless?: boolean, setup?: string[]): QualyxConfig => ({
      organization: {
        name: 'Org',
        ...(headless === undefined ? {} : { defaults: { timeout: 30000, retries: 0, headless } }),
      },
      apps: [{ ...mockApp, ...(setup ? { setup } : {}), rules: [mockApp.rules[0]] }],
    });
    const headlessCalls = () => vi.mocked(runClaude).mock.calls.map((c) => c[1]?.headless);

    it('opens a visible browser when the config says headless: false', async () => {
      await new Executor(withHeadless(false), { retries: 0 }).run();
      expect(headlessCalls()).toEqual([false]);
    });

    it('--headed forces a visible browser', async () => {
      await new Executor(withHeadless(true), { retries: 0, headed: true }).run();
      expect(headlessCalls()).toEqual([false]);
    });

    it('stays headless by default', async () => {
      await new Executor(withHeadless(undefined), { retries: 0 }).run();
      await new Executor(mockConfig, { retries: 0, rule: 'rule-1' }).run();
      expect(headlessCalls()).toEqual([true, true]);
    });

    it('app setup follows the same rule', async () => {
      await new Executor(withHeadless(false, ['Accept cookies']), { retries: 0 }).run();
      expect(headlessCalls()).toEqual([false, false]);
    });

    it('forceHeadless beats the config', async () => {
      await new Executor(withHeadless(false), { retries: 0, forceHeadless: true }).run();
      expect(headlessCalls()).toEqual([true]);
    });
  });

  describe('setup timeout', () => {
    const setupConfig = (defaults?: { timeout: number }): QualyxConfig => ({
      organization: {
        name: 'Org',
        ...(defaults ? { defaults: { retries: 0, headless: true, ...defaults } } : {}),
      },
      apps: [{ ...mockApp, setup: ['Log in'], rules: [mockApp.rules[0], mockApp.rules[1]] }],
    });
    const setupTimeout = () =>
      vi.mocked(runClaude).mock.calls.find(([p]) => p.includes('Log in'))?.[1]?.timeout;

    it.each([false, true])('uses --timeout for setup (parallel=%s)', async (parallel) => {
      await new Executor(setupConfig({ timeout: 30000 }), {
        retries: 0,
        timeout: 120000,
        parallel,
      }).run();
      expect(setupTimeout()).toBe(120000);
      expect(runClaude).toHaveBeenCalledTimes(3);
    });

    it.each([false, true])('falls back to the config default (parallel=%s)', async (parallel) => {
      await new Executor(setupConfig({ timeout: 45000 }), { retries: 0, parallel }).run();
      expect(setupTimeout()).toBe(45000);
    });

    it('falls back to 30000 with no flag and no default', async () => {
      await new Executor(setupConfig(), { retries: 0 }).run();
      expect(setupTimeout()).toBe(30000);
    });
  });
});
