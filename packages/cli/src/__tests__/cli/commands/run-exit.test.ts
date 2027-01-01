import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { RunResult } from '@qualyx/core';

const mocks = vi.hoisted(() => ({ run: vi.fn(), sendAll: vi.fn() }));

vi.mock('@qualyx/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qualyx/core')>();
  return {
    ...actual,
    loadConfig: vi.fn(() => ({
      config: { organization: { name: 'Test' }, apps: [] },
      warnings: [],
    })),
    Executor: class {
      run = mocks.run;
      getExecutionPreview = () => [{}]; // one matching test, or runRun exits with an error
    },
    saveRunResult: vi.fn(),
    sendAllNotifications: mocks.sendAll,
  };
});

import { runRun } from '../../../cli/commands/run.js';

const NOW = new Date().toISOString();

function makeRun(status: 'passed' | 'failed'): RunResult {
  const failed = status === 'failed' ? 1 : 0;
  return {
    runId: 'run-exit',
    startedAt: NOW,
    completedAt: NOW,
    duration: 1,
    totalTests: 1,
    passed: 1 - failed,
    failed,
    skipped: 0,
    environment: 'production',
    results: [
      {
        ruleId: 'r1',
        ruleName: 'Checkout',
        appName: 'shop',
        status,
        severity: 'critical',
        startedAt: NOW,
        completedAt: NOW,
        duration: 0,
        steps: [],
        validations: [],
        ...(failed ? { error: 'Setup failed: Login button not found' } : {}),
        retryCount: 0,
      },
    ],
  };
}

describe('runRun exit code', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mocks.run.mockReset();
    mocks.sendAll.mockReset().mockResolvedValue([]);
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    exitSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('exits 1 and notifies when a test failed because its setup failed', async () => {
    mocks.run.mockResolvedValue(makeRun('failed'));
    await runRun({ save: false });
    expect(mocks.sendAll).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('does not exit with an error when everything passed', async () => {
    mocks.run.mockResolvedValue(makeRun('passed'));
    await runRun({ save: false });
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
