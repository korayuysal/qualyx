import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { QualyxStorage } from '../../storage/sqlite.js';
import type { RunResult, TestResult } from '../../types/index.js';

const NOW = new Date().toISOString();

function makeTest(appName: string, ruleId: string, status: TestResult['status']): TestResult {
  return {
    ruleId,
    ruleName: ruleId,
    appName,
    status,
    severity: 'high',
    startedAt: NOW,
    completedAt: NOW,
    duration: 10,
    steps: [],
    validations: [],
    retryCount: 0,
  };
}

function makeRun(runId: string, results: TestResult[]): RunResult {
  return {
    runId,
    startedAt: NOW,
    completedAt: NOW,
    duration: 10,
    totalTests: results.length,
    passed: results.filter((r) => r.status === 'passed').length,
    failed: results.filter((r) => r.status === 'failed').length,
    skipped: 0,
    results,
    environment: 'test',
  };
}

describe('QualyxStorage.saveRun', () => {
  let dir: string;
  let dbPath: string;
  let storage: QualyxStorage;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'qualyx-'));
    dbPath = join(dir, 'history.db');
    storage = new QualyxStorage(dbPath);
  });

  afterEach(() => {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('saves two apps that share a rule ID', () => {
    const run = makeRun('run-1', [
      makeTest('shop', 'login', 'passed'),
      makeTest('admin', 'login', 'failed'),
    ]);
    expect(() => storage.saveRun(run)).not.toThrow();

    const saved = storage.getRun('run-1');
    expect(saved?.results.map((r) => r.appName).sort()).toEqual(['admin', 'shop']);
    expect(storage.getTestHistory('login', 'shop').map((r) => r.status)).toEqual(['passed']);
    expect(storage.getTestHistory('login', 'admin').map((r) => r.status)).toEqual(['failed']);
  });

  it('keeps history across runs', () => {
    storage.saveRun(makeRun('run-1', [makeTest('shop', 'login', 'passed')]));
    storage.saveRun(makeRun('run-2', [makeTest('shop', 'login', 'failed')]));
    expect(storage.getTestHistory('login', 'shop')).toHaveLength(2);
  });

  it('does not collide for app/rule pairs that join to the same string', () => {
    const run = makeRun('run-1', [
      makeTest('a-b', 'x', 'passed'),
      makeTest('a', 'b-x', 'passed'),
    ]);
    expect(() => storage.saveRun(run)).not.toThrow();
    expect(storage.getRun('run-1')?.results).toHaveLength(2);
  });

  it('still reads rows saved with the old ID format', () => {
    storage.close();
    const raw = new Database(dbPath);
    raw
      .prepare(
        `INSERT INTO runs (id, started_at, completed_at, duration, total_tests, passed, failed, skipped, environment, results_json)
         VALUES ('old-run', ?, ?, 1, 1, 1, 0, 0, 'test', '[]')`
      )
      .run(NOW, NOW);
    raw
      .prepare(
        `INSERT INTO test_results (id, run_id, rule_id, rule_name, app_name, status, severity, started_at, completed_at, duration, retry_count, steps_json, validations_json)
         VALUES ('old-run-login', 'old-run', 'login', 'login', 'shop', 'passed', 'high', ?, ?, 1, 0, '[]', '[]')`
      )
      .run(NOW, NOW);
    raw.close();

    storage = new QualyxStorage(dbPath);
    storage.saveRun(makeRun('run-new', [makeTest('shop', 'login', 'failed')]));
    expect(storage.getTestHistory('login', 'shop')).toHaveLength(2);
  });

  it('returns the metrics of a saved run', () => {
    const metrics = { pageLoadTime: 1200, largestContentfulPaint: 1800, totalRequestCount: 45 };
    const test = { ...makeTest('shop', 'login', 'passed'), metrics };
    storage.saveRun(makeRun('run-metrics', [test]));
    expect(storage.getRun('run-metrics')?.results[0].metrics).toEqual(metrics);
  });
});
