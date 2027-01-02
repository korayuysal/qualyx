import { describe, it, expect, vi, afterEach } from 'vitest';
import { ConsoleReporter } from '../../reporters/console.js';
import { formatMetrics } from '../../reporters/metrics.js';
import type { TestResult } from '../../types/index.js';

const NOW = new Date().toISOString();
const result: TestResult = {
  ruleId: 'home',
  ruleName: 'Home',
  appName: 'shop',
  status: 'passed',
  severity: 'high',
  startedAt: NOW,
  completedAt: NOW,
  duration: 10,
  steps: [],
  validations: [],
  retryCount: 0,
  metrics: { pageLoadTime: 1500, totalRequestCount: 45, totalTransferSize: 2048 },
};

function logged(spy: { mock: { calls: unknown[][] } }): string {
  return spy.mock.calls.map((c) => c.join(' ')).join('\n');
}

describe('ConsoleReporter metrics', () => {
  afterEach(() => vi.restoreAllMocks());

  it('prints metrics in verbose mode', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await new ConsoleReporter({ verbose: true }).getCallbacks().onTestComplete?.(result);
    const out = logged(log);
    expect(out).toContain('Performance:');
    expect(out).toContain('Page load: 1.5 s');
    expect(out).toContain('Requests: 45');
    expect(out).toContain('Transferred: 2.0 KB');
  });

  it('prints no metrics without verbose', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await new ConsoleReporter({ verbose: false }).getCallbacks().onTestComplete?.(result);
    expect(logged(log)).not.toContain('Performance:');
  });

  it('prints metrics in the detailed results', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    new ConsoleReporter().printDetailedResults({
      runId: 'r',
      startedAt: NOW,
      completedAt: NOW,
      duration: 1,
      totalTests: 1,
      passed: 1,
      failed: 0,
      skipped: 0,
      results: [result],
      environment: 'test',
    });
    expect(logged(log)).toContain('Page load: 1.5 s');
  });
});

describe('formatMetrics', () => {
  it('returns nothing without metrics', () => {
    expect(formatMetrics(undefined)).toEqual([]);
    expect(formatMetrics({})).toEqual([]);
  });

  it('formats times, counts and bytes', () => {
    expect(formatMetrics({ pageLoadTime: 999, totalTransferSize: 500 })).toEqual([
      { label: 'Page load', value: '999 ms' },
      { label: 'Transferred', value: '500 B' },
    ]);
  });
});
