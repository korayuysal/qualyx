import { describe, it, expect } from 'vitest';
import { HtmlReporter } from '../../reporters/html.js';
import type { RunResult, TestResult } from '../../types/index.js';

const NOW = new Date().toISOString();

function makeRun(extra: Partial<TestResult> = {}): RunResult {
  const test: TestResult = {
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
    ...extra,
  };
  return {
    runId: 'run-1',
    startedAt: NOW,
    completedAt: NOW,
    duration: 10,
    totalTests: 1,
    passed: 1,
    failed: 0,
    skipped: 0,
    results: [test],
    environment: 'test',
  };
}

describe('HtmlReporter metrics', () => {
  it('shows the metrics of a test', () => {
    const html = new HtmlReporter().generate(
      makeRun({
        metrics: { pageLoadTime: 800, largestContentfulPaint: 1234, totalRequestCount: 45, totalTransferSize: 3 * 1024 * 1024 },
      }),
    );
    expect(html).toContain('<div class="metrics-list">');
    expect(html).toContain('Performance');
    expect(html).toContain('Largest contentful paint');
    expect(html).toContain('1.2 s');
    expect(html).toContain('800 ms');
    expect(html).toContain('45');
    expect(html).toContain('3.0 MB');
  });

  it('shows no performance block without metrics', () => {
    const html = new HtmlReporter().generate(makeRun());
    expect(html).not.toContain('<div class="metrics-list">');
  });
});
