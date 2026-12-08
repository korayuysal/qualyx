import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Executor, type QualyxConfig, type TestResult } from '@qualyx/core';
import type { BenchCase } from './cases.js';
import { startDemoServer, type DemoServer } from './server.js';
import { scoreBenchmark, type BenchScore, type CaseOutcomes, type RunOutcome, type Verdict } from './scoring.js';
import { renderMarkdown } from './report.js';

export const RESULTS_DIR = fileURLToPath(new URL('../results/', import.meta.url));

/** Every case gets the same app name: a case id would tell the agent which bug to look for. */
export const BENCH_APP_NAME = 'Harbor & Pine shop';

export interface BenchSettings {
  repeat: number;
  concurrency: number;
  timeoutMs: number;
  retries: number;
}

export interface BenchOptions extends BenchSettings {
  cases: BenchCase[];
  outDir: string;
  log?: (line: string) => void;
}

export interface BenchCaseReport extends CaseOutcomes {
  rule: string;
}

export interface BenchReport {
  startedAt: string;
  finishedAt: string;
  wallClockMs: number;
  settings: BenchSettings;
  score: BenchScore;
  cases: BenchCaseReport[];
}

export interface BenchRunResult {
  report: BenchReport;
  jsonPath: string;
  markdownPath: string;
}

function toVerdict(status: TestResult['status']): Verdict {
  if (status === 'passed') return 'pass';
  if (status === 'failed') return 'fail';
  return 'skipped';
}

// Another branch adds costUsd to TestResult; read it when the Executor reports it.
function readCost(result: TestResult): number | undefined {
  const cost = (result as TestResult & { costUsd?: unknown }).costUsd;
  return typeof cost === 'number' && Number.isFinite(cost) ? cost : undefined;
}

export function buildCaseConfig(benchCase: BenchCase, url: string, settings: BenchSettings): QualyxConfig {
  return {
    organization: {
      name: 'Qualyx bench',
      defaults: { timeout: settings.timeoutMs, retries: settings.retries, headless: true },
    },
    apps: [
      {
        name: BENCH_APP_NAME,
        url,
        // The demo shop takes no real payments, so the agent may press Pay.
        payment_test_mode: true,
        rules: [benchCase.rule],
      },
    ],
  };
}

async function runOnce(server: DemoServer, benchCase: BenchCase, settings: BenchSettings): Promise<RunOutcome> {
  const config = buildCaseConfig(benchCase, server.variantUrl(benchCase.bugs), settings);
  const started = Date.now();
  try {
    const run = await new Executor(config, { retries: settings.retries, timeout: settings.timeoutMs }).run();
    const result = run.results[0];
    if (!result) throw new Error('Executor returned no result');
    const verdict = toVerdict(result.status);
    return {
      verdict,
      durationMs: result.duration,
      costUsd: readCost(result),
      ...(verdict === 'fail' && result.error ? { error: result.error } : {}),
    };
  } catch (err) {
    return {
      verdict: 'fail',
      errored: true,
      error: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - started,
    };
  }
}

async function runPool<T>(jobs: Array<() => Promise<T>>, concurrency: number): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      await job();
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, jobs.length)) }, worker));
}

export function plannedRuns(cases: number, settings: Pick<BenchSettings, 'repeat' | 'retries'>): { min: number; max: number } {
  const min = cases * settings.repeat;
  return { min, max: min * (1 + settings.retries) };
}

function fileStamp(iso: string): string {
  return iso.replace(/\.\d+Z$/, 'Z').replace(/[:]/g, '-');
}

/** Starts the demo shop, runs every case `repeat` times through the real Executor and writes the report. */
export async function runBenchmark(options: BenchOptions): Promise<BenchRunResult> {
  const { cases, outDir, log = () => {} } = options;
  const settings: BenchSettings = {
    repeat: options.repeat,
    concurrency: options.concurrency,
    timeoutMs: options.timeoutMs,
    retries: options.retries,
  };
  const startedAt = new Date();
  const outcomes = cases.map<BenchCaseReport>((c) => ({
    caseId: c.id,
    rule: c.rule.id,
    expected: c.expect,
    bugs: c.bugs,
    runs: [],
  }));

  const server = await startDemoServer();
  try {
    const total = cases.length * settings.repeat;
    let done = 0;
    const jobs: Array<() => Promise<void>> = [];
    // Repeat-major order spreads a case's repeats over the run, so they are less likely to share a hiccup.
    for (let repeat = 0; repeat < settings.repeat; repeat++) {
      cases.forEach((benchCase, i) => {
        jobs.push(async () => {
          const outcome = await runOnce(server, benchCase, settings);
          outcomes[i].runs.push(outcome);
          done++;
          const cost = outcome.costUsd === undefined ? '' : ` $${outcome.costUsd.toFixed(2)}`;
          const note = outcome.errored ? ' (error)' : '';
          log(
            `[${done}/${total}] ${benchCase.id} #${repeat + 1}: ${outcome.verdict}${note}, expected ${benchCase.expect}` +
              ` (${Math.round(outcome.durationMs / 1000)}s${cost})`,
          );
        });
      });
    }
    await runPool(jobs, settings.concurrency);
  } finally {
    await server.close();
  }

  const finishedAt = new Date();
  const report: BenchReport = {
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    wallClockMs: finishedAt.getTime() - startedAt.getTime(),
    settings,
    score: scoreBenchmark(outcomes),
    cases: outcomes,
  };

  await mkdir(outDir, { recursive: true });
  const base = join(outDir, `bench-${fileStamp(report.startedAt)}`);
  const jsonPath = `${base}.json`;
  const markdownPath = `${base}.md`;
  await writeFile(jsonPath, JSON.stringify(report, null, 2) + '\n');
  await writeFile(markdownPath, renderMarkdown(report));
  return { report, jsonPath, markdownPath };
}
