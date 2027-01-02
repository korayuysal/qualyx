import { randomUUID } from 'node:crypto';
import type {
  QualyxConfig,
  App,
  Rule,
  TestResult,
  RunResult,
  RunOptions,
  PromptContext,
  ClaudeResponse,
  ClaudeRunnerOptions,
} from './types/index.js';
import { getApp, getRule, getEnvironmentUrl, getAppSetup } from './config-loader.js';
import { buildExecutionPrompt, buildDryRunPrompt } from './prompt-builder.js';
import { runClaude, isClaudeAvailable } from './claude-runner.js';
import { generateTestData, mailosaurEmailDomain, redactSecrets, type TestDataSet } from './test-data.js';
import {
  shouldRetry,
  buildRetryContext,
  calculateRetryDelay,
  sleep,
  analyzeFailure,
} from './retry-handler.js';

export interface ExecutorCallbacks {
  onTestStart?: (app: App, rule: Rule) => void | Promise<void>;
  onTestComplete?: (result: TestResult) => void | Promise<void>;
  onTestRetry?: (app: App, rule: Rule, attempt: number, maxRetries: number) => void | Promise<void>;
  onRunStart?: (totalTests: number) => void | Promise<void>;
  onRunComplete?: (result: RunResult) => void | Promise<void>;
  onSetupStart?: (app: App) => void | Promise<void>;
  onSetupComplete?: (app: App, success: boolean, error?: string) => void | Promise<void>;
}

export interface ExecutorOptions extends RunOptions {
  callbacks?: ExecutorCallbacks;
  /** Stops the run: no new test starts and the running Claude process is killed. */
  signal?: AbortSignal;
  /** Where the browser's screenshots are kept (the worker's run folder). */
  screenshotDir?: string;
  /** Keep the browser off localhost, private networks and cloud metadata (the hosted worker). */
  blockPrivateNetwork?: boolean;
  /** Always run without a visible browser, whatever the config says (servers have no display). */
  forceHeadless?: boolean;
  /** Called before each test starts. Return a reason to skip this test and every one after it. */
  beforeTest?: () => Promise<{ code: string; message: string } | null>;
  /** Called with the run's total cost so far (tests + setup) whenever it grows. */
  onCostUpdate?: (totalCostUsd: number) => void | Promise<void>;
}

/** Add two reported costs; undefined if neither was reported. Rounded to drop float noise. */
export function addCost(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined && b === undefined) return undefined;
  return Math.round(((a ?? 0) + (b ?? 0)) * 1e6) / 1e6;
}

/** Two apps may share a rule ID, so a result is placed by app and rule. */
const orderKey = (appName: string, ruleId: string): string => `${appName}\u0000${ruleId}`;

/**
 * Main executor class that orchestrates test runs.
 */
export class Executor {
  private config: QualyxConfig;
  private options: ExecutorOptions;
  private callbacks: ExecutorCallbacks;
  private setupCompleted: Map<string, boolean>;
  private setupErrors: Map<string, string>;
  private runId: string = randomUUID();
  private setupCostUsd: number | undefined;
  private spentUsd: number | undefined;
  private stopReason: { code: string; message: string } | null = null;

  constructor(config: QualyxConfig, options: ExecutorOptions = {}) {
    this.config = config;
    this.options = options;
    this.callbacks = options.callbacks || {};
    this.setupCompleted = new Map();
    this.setupErrors = new Map();
  }

  /** Cost so far (tests + setup). Still readable after run() throws. */
  get costUsd(): number | undefined {
    return this.spentUsd;
  }

  /**
   * Execute all tests or filtered tests based on options.
   */
  async run(): Promise<RunResult> {
    // Check if Claude is available (unless dry-run)
    if (!this.options.dryRun) {
      const claudeAvailable = await isClaudeAvailable();
      if (!claudeAvailable) {
        throw new Error(
          'Claude Code CLI is not available. Please install it with: npm install -g @anthropic-ai/claude-code'
        );
      }
    }

    this.runId = randomUUID();
    this.setupCostUsd = undefined;
    this.spentUsd = undefined;
    this.stopReason = null;
    const runId = this.runId;
    const startedAt = new Date().toISOString();

    // Get tests to run based on filters
    const testsToRun = this.getTestsToRun();

    // Notify run start
    await this.callbacks.onRunStart?.(testsToRun.length);

    // Execute tests (parallel or sequential)
    const results = this.options.parallel
      ? await this.executeParallel(testsToRun)
      : await this.executeSequential(testsToRun);

    const completedAt = new Date().toISOString();
    const duration = new Date(completedAt).getTime() - new Date(startedAt).getTime();
    const costUsd = results.reduce<number | undefined>((sum, r) => addCost(sum, r.costUsd), this.setupCostUsd);

    const runResult: RunResult = {
      runId,
      startedAt,
      completedAt,
      duration,
      totalTests: results.length,
      passed: results.filter((r) => r.status === 'passed').length,
      failed: results.filter((r) => r.status === 'failed').length,
      skipped: results.filter((r) => r.status === 'skipped').length,
      results,
      environment: this.options.environment || 'default',
      ...(costUsd !== undefined ? { costUsd } : {}),
    };

    // Notify run complete
    await this.callbacks.onRunComplete?.(runResult);

    return runResult;
  }

  /**
   * Execute tests sequentially.
   */
  private async executeSequential(testsToRun: Array<{ app: App; rule: Rule }>): Promise<TestResult[]> {
    const results: TestResult[] = [];

    for (const { app, rule } of testsToRun) {
      if (await this.checkStop()) {
        const skipResult = this.createStopResult(app, rule);
        results.push(skipResult);
        await this.callbacks.onTestComplete?.(skipResult);
        continue;
      }

      // Run setup if needed and not skipped
      if (
        !rule.skip_setup &&
        app.setup?.length &&
        !this.setupCompleted.has(app.name) &&
        !this.setupErrors.has(app.name)
      ) {
        await this.runSetup(app);
      }

      // Check if setup failed for this app
      if (this.setupErrors.has(app.name) && !rule.skip_setup) {
        const failedResult = this.createSetupFailedResult(app, rule);
        results.push(failedResult);
        await this.callbacks.onTestComplete?.(failedResult);
        continue;
      }

      const result = await this.executeTest(app, rule);
      results.push(result);
    }

    return results;
  }

  /**
   * Execute tests in parallel with concurrency limit.
   */
  private async executeParallel(testsToRun: Array<{ app: App; rule: Rule }>): Promise<TestResult[]> {
    const maxParallel = this.options.maxParallel ?? 3;
    const results: TestResult[] = [];

    // First, run all setups sequentially to avoid race conditions
    const appsWithSetup = new Set<string>();
    for (const { app, rule } of testsToRun) {
      if (!rule.skip_setup && app.setup?.length && !appsWithSetup.has(app.name)) {
        appsWithSetup.add(app.name);
        if (await this.checkStop()) break;
        if (!this.setupCompleted.has(app.name)) {
          await this.runSetup(app);
        }
      }
    }

    // Create a queue of tests
    const queue = [...testsToRun];

    // Each worker takes the next test until none is left, so waiting for the workers waits for every test.
    const work = async (): Promise<void> => {
      for (let test = queue.shift(); test; test = queue.shift()) {
        const { app, rule } = test;
        if (await this.checkStop()) {
          const skipResult = this.createStopResult(app, rule);
          results.push(skipResult);
          await this.callbacks.onTestComplete?.(skipResult);
        } else if (this.setupErrors.has(app.name) && !rule.skip_setup) {
          const failedResult = this.createSetupFailedResult(app, rule);
          results.push(failedResult);
          await this.callbacks.onTestComplete?.(failedResult);
        } else {
          const result = await this.executeTest(app, rule);
          results.push(result);
        }
      }
    };

    const workers = Array.from({ length: Math.min(maxParallel, queue.length) }, work);
    try {
      await Promise.all(workers);
    } catch (error) {
      queue.length = 0; // cancelled: no further test starts
      throw error;
    }

    // Sort results to maintain original order
    const orderMap = new Map(testsToRun.map(({ app, rule }, i) => [orderKey(app.name, rule.id), i]));
    results.sort(
      (a, b) => (orderMap.get(orderKey(a.appName, a.ruleId)) ?? 0) - (orderMap.get(orderKey(b.appName, b.ruleId)) ?? 0),
    );

    return results;
  }

  /** Asks beforeTest once; after it gives a reason, that reason stays and no further test starts. */
  private async checkStop(): Promise<boolean> {
    this.stopReason ??= (await this.options.beforeTest?.()) ?? null;
    return this.stopReason !== null;
  }

  private createStopResult(app: App, rule: Rule): TestResult {
    const reason = this.stopReason;
    return this.createSkipResult(app, rule, `[${reason?.code}] ${reason?.message}`);
  }

  /** Setup broke, so nothing was verified: that is a failure, not a skip. */
  private createSetupFailedResult(app: App, rule: Rule): TestResult {
    return {
      ...this.createSkipResult(app, rule, `Setup failed: ${this.setupErrors.get(app.name)}`),
      status: 'failed',
    };
  }

  /** Setup errors reach reports and notifications, so they get the same redaction as test output. */
  private redactSetupError(message: string): string {
    return redactSecrets(message, [this.config.integrations?.mailosaur?.api_key ?? '']);
  }

  /** Add to the run's total cost and report it when it grew. */
  private async addSpend(cost: number | undefined): Promise<void> {
    if (cost === undefined) return;
    const next = addCost(this.spentUsd, cost);
    if (next === this.spentUsd) return;
    this.spentUsd = next;
    if (next !== undefined) await this.options.onCostUpdate?.(next);
  }

  /**
   * Create a skip result for a test.
   */
  private createSkipResult(app: App, rule: Rule, error: string): TestResult {
    return {
      ruleId: rule.id,
      ruleName: rule.name,
      appName: app.name,
      status: 'skipped',
      severity: rule.severity,
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      duration: 0,
      steps: [],
      validations: [],
      error,
      retryCount: 0,
    };
  }

  /**
   * Get the list of tests to run based on filters.
   */
  private getTestsToRun(): Array<{ app: App; rule: Rule }> {
    const tests: Array<{ app: App; rule: Rule }> = [];

    for (const app of this.config.apps) {
      // Filter by app name if specified
      if (this.options.app && app.name !== this.options.app) {
        continue;
      }

      for (const rule of app.rules) {
        // Filter by rule ID if specified
        if (this.options.rule && rule.id !== this.options.rule) {
          continue;
        }

        tests.push({ app, rule });
      }
    }

    return tests;
  }

  /**
   * Execute a single test with retry logic.
   */
  private async executeTest(app: App, rule: Rule): Promise<TestResult> {
    this.options.signal?.throwIfAborted();
    // Notify test start
    await this.callbacks.onTestStart?.(app, rule);

    const startedAt = new Date().toISOString();
    const maxRetries = this.options.retries ?? this.config.organization.defaults?.retries ?? 2;
    const timeout = this.options.timeout ?? rule.timeout ?? this.config.organization.defaults?.timeout ?? 30000;

    let result: ClaudeResponse;
    let retryCount = 0;
    let lastContext: PromptContext = this.buildContext(app, rule);

    // Initial execution
    const prompt = this.options.dryRun
      ? buildDryRunPrompt(lastContext)
      : buildExecutionPrompt(lastContext);

    result = await runClaude(prompt, this.claudeOptions(timeout));
    let costUsd = result.costUsd;

    // Retry loop
    while (shouldRetry(result, retryCount, maxRetries)) {
      retryCount++;

      // Notify retry
      await this.callbacks.onTestRetry?.(app, rule, retryCount, maxRetries);

      // Wait before retry (exponential backoff)
      await sleep(calculateRetryDelay(retryCount - 1));

      // Build enhanced context with failure information
      lastContext = buildRetryContext(lastContext, result, retryCount);
      // A failed attempt may already have registered this email or booked with these names.
      if (lastContext.testData) {
        lastContext = { ...lastContext, testData: this.buildTestData(app, rule, retryCount) };
      }

      // Execute with enhanced context
      const retryPrompt = buildExecutionPrompt(lastContext);
      result = await runClaude(retryPrompt, this.claudeOptions(timeout));
      costUsd = addCost(costUsd, result.costUsd);
    }

    const completedAt = new Date().toISOString();
    const duration = new Date(completedAt).getTime() - new Date(startedAt).getTime();

    const testResult: TestResult = {
      ruleId: rule.id,
      ruleName: rule.name,
      appName: app.name,
      status: result.status,
      severity: rule.severity,
      startedAt,
      completedAt,
      duration,
      ...redactSecrets(
        { steps: result.steps, validations: result.validations, error: result.error },
        [this.config.integrations?.mailosaur?.api_key ?? ''], // the server ID is not secret
      ),
      screenshot: result.screenshot,
      retryCount,
      ...(lastContext.testData ? { testData: lastContext.testData } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(result.metrics ? { metrics: result.metrics } : {}),
    };

    // Count the cost first: onTestComplete may throw (cancelled run) and the cost must not be lost.
    await this.addSpend(costUsd);

    // Notify test complete
    await this.callbacks.onTestComplete?.(testResult);

    return testResult;
  }

  /**
   * Build the prompt context for a test.
   */
  private buildContext(app: App, rule: Rule): PromptContext {
    return {
      app,
      rule,
      environment: this.options.environment,
      credentials: this.resolveCredentials(app),
      collectMetrics: this.options.collectMetrics,
      mailosaur: this.config.integrations?.mailosaur,
      testData: rule.generate_test_data ? this.buildTestData(app, rule, 0) : undefined,
    };
  }

  private buildTestData(app: App, rule: Rule, attempt: number): TestDataSet {
    const mailosaur = this.config.integrations?.mailosaur;
    return generateTestData({
      seed: `${this.runId}:${app.name}:${rule.id}:${attempt}`,
      locale: app.locale,
      emailDomain: mailosaur ? mailosaurEmailDomain(mailosaur.server_id) : undefined,
    });
  }

  private headless(): boolean {
    if (this.options.headed) return false;
    if (this.options.forceHeadless) return true;
    return this.config.organization.defaults?.headless ?? true;
  }

  private claudeOptions(timeout: number): Partial<ClaudeRunnerOptions> {
    return {
      timeout,
      dryRun: this.options.dryRun,
      headless: this.headless(),
      signal: this.options.signal,
      env: this.claudeEnv(),
      screenshotDir: this.options.screenshotDir,
      blockPrivateNetwork: this.options.blockPrivateNetwork,
    };
  }

  /** Secrets the agent may use but that must stay out of the prompt (and so out of logs and reports). */
  private claudeEnv(): Record<string, string> {
    const mailosaur = this.config.integrations?.mailosaur;
    return mailosaur ? { MAILOSAUR_API_KEY: mailosaur.api_key, MAILOSAUR_SERVER_ID: mailosaur.server_id } : {};
  }

  /**
   * Resolve credentials from app auth configuration.
   */
  private resolveCredentials(app: App): Record<string, string> {
    if (!app.auth?.credentials) {
      return {};
    }
    return app.auth.credentials;
  }

  /**
   * Run setup steps for an app.
   */
  private async runSetup(app: App): Promise<void> {
    const setupSteps = getAppSetup(app);
    if (!setupSteps.length) {
      this.setupCompleted.set(app.name, true);
      return;
    }

    // Notify setup start
    await this.callbacks.onSetupStart?.(app);

    // Create a virtual rule for setup
    const setupRule: Rule = {
      id: `__setup__${app.name}`,
      name: `Setup for ${app.name}`,
      severity: 'critical',
      steps: setupSteps,
      validations: [],
    };

    const timeout = this.options.timeout ?? this.config.organization.defaults?.timeout ?? 30000;
    const context: PromptContext = {
      app,
      rule: setupRule,
      environment: this.options.environment,
      credentials: this.resolveCredentials(app),
    };

    try {
      const prompt = this.options.dryRun
        ? buildDryRunPrompt(context)
        : buildExecutionPrompt(context);

      const result = await runClaude(prompt, this.claudeOptions(timeout));
      this.setupCostUsd = addCost(this.setupCostUsd, result.costUsd);
      await this.addSpend(result.costUsd);

      if (result.status === 'passed') {
        this.setupCompleted.set(app.name, true);
        await this.callbacks.onSetupComplete?.(app, true);
      } else {
        const setupError = this.redactSetupError(result.error || 'Setup failed');
        this.setupErrors.set(app.name, setupError);
        await this.callbacks.onSetupComplete?.(app, false, setupError);
      }
    } catch (error) {
      const errorMessage = this.redactSetupError(error instanceof Error ? error.message : 'Unknown setup error');
      this.setupErrors.set(app.name, errorMessage);
      await this.callbacks.onSetupComplete?.(app, false, errorMessage);
    }
  }

  /**
   * Get a preview of what would be executed (for dry-run mode).
   */
  getExecutionPreview(): Array<{
    app: string;
    rule: string;
    severity: string;
    steps: number;
    prompt: string;
  }> {
    const testsToRun = this.getTestsToRun();

    return testsToRun.map(({ app, rule }) => {
      const context = this.buildContext(app, rule);
      const prompt = buildDryRunPrompt(context);

      return {
        app: app.name,
        rule: rule.id,
        severity: rule.severity,
        steps: rule.steps.length,
        prompt,
      };
    });
  }
}

/**
 * Create and run an executor with the given configuration.
 */
export async function executeTests(
  config: QualyxConfig,
  options: ExecutorOptions = {}
): Promise<RunResult> {
  const executor = new Executor(config, options);
  return executor.run();
}
