import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { BUGS } from '../bugs.js';
import { loadCases } from '../cases.js';
import { main } from '../cli.js';
import type { BenchReport } from '../runner.js';

// Runs the whole benchmark through the real Executor with a fake `claude` on PATH. By default the fake fails a run
// when the served app differs from the clean one. No network, no real Claude. Claude gets only an allowlisted
// environment, so the fake reads its settings from fake.json next to itself.
const FAKE_CLAUDE = `#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { dir, mode = 'oracle' } = JSON.parse(readFileSync(join(__dirname, 'fake.json'), 'utf-8'));
if (process.argv.includes('--version')) {
  console.log('0.0.0 (fake claude)');
  process.exit(0);
}
let prompt = '';
process.stdin.on('data', (chunk) => (prompt += chunk));
process.stdin.on('end', async () => {
  appendFileSync(join(dir, 'prompts.log'), prompt + '\\n<<<END>>>\\n');
  if (mode === 'crash') process.exit(3);
  const url = /\\*\\*URL:\\*\\* (\\S+)/.exec(prompt)[1];
  let status = 'passed';
  if (mode === 'oracle') {
    const clean = new URL('/', url).href;
    for (const file of ['index.html', 'js/shop.js', 'js/ui.js', 'css/styles.css']) {
      const [served, expected] = await Promise.all([fetch(url + file), fetch(clean + file)].map((p) => p.then((r) => r.text())));
      if (served !== expected) status = 'failed';
    }
  }
  if (mode === 'alternate') {
    const counter = join(dir, 'counter');
    const n = existsSync(counter) ? Number(readFileSync(counter, 'utf-8')) : 0;
    writeFileSync(counter, String(n + 1));
    status = n % 2 === 0 ? 'passed' : 'failed';
  }
  const answer = { status, steps: [], validations: [], error: status === 'failed' ? 'Found a problem' : undefined };
  process.stdout.write(JSON.stringify({
    type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.01,
    result: 'I checked the page. Result:\\n' + JSON.stringify(answer),
  }));
});
`;

const quietIo = () => {
  const lines: string[] = [];
  return { lines, io: { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) } };
};

let root: string;
let fakeDir: string;
const savedEnv = { PATH: process.env.PATH };
let bin: string;
const setFake = (mode?: string) => writeFileSync(join(bin, 'fake.json'), JSON.stringify({ dir: fakeDir, mode }));

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'qualyx-bench-pipeline-'));
  bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), FAKE_CLAUDE);
  chmodSync(join(bin, 'claude'), 0o755);
  process.env.PATH = `${bin}${delimiter}${savedEnv.PATH ?? ''}`;
});

beforeEach(() => {
  fakeDir = mkdtempSync(join(root, 'run-'));
  setFake();
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

function readReport(outDir: string): { report: BenchReport; markdown: string } {
  const files = readdirSync(outDir);
  const json = files.find((f) => f.endsWith('.json'));
  const md = files.find((f) => f.endsWith('.md'));
  expect(json && md, files.join(', ')).toBeTruthy();
  return {
    report: JSON.parse(readFileSync(join(outDir, json!), 'utf-8')),
    markdown: readFileSync(join(outDir, md!), 'utf-8'),
  };
}

const prompts = () => readFileSync(join(fakeDir, 'prompts.log'), 'utf-8').split('<<<END>>>').filter((p) => p.trim());

describe('benchmark pipeline', () => {
  it('refuses to start without --yes and prints the number of Claude runs', async () => {
    const outDir = join(fakeDir, 'out');
    const { lines, io } = quietIo();
    const code = await main(['--repeat', '3', '--retries', '1', '--out', outDir], io);

    const cases = loadCases().length;
    expect(code).toBe(1);
    expect(lines.join('\n')).toContain(`${cases} cases × 3 repeats = ${cases * 3} Claude runs (up to ${cases * 6} with retries)`);
    expect(lines.join('\n')).toContain('--yes');
    expect(existsSync(join(fakeDir, 'prompts.log'))).toBe(false);
    expect(existsSync(outDir)).toBe(false);
  });

  it('runs every case through the Executor and scores the verdicts', async () => {
    const outDir = join(fakeDir, 'out');
    const { lines, io } = quietIo();
    const code = await main(['--yes', '--concurrency', '4', '--timeout', '60', '--out', outDir], io);
    expect(code, lines.join('\n')).toBe(0);

    const { report, markdown } = readReport(outDir);
    const cases = loadCases();
    // The fake fails every app that differs from the clean one, so it catches every planted bug but also fails
    // the cases whose bug the rule does not cover.
    const unrelated = cases.filter((c) => c.expect === 'pass' && c.bugs.length > 0);
    const clean = cases.filter((c) => c.expect === 'pass').length;
    expect(unrelated.length).toBeGreaterThan(0);
    // Every run must have answered; a crash or timeout would be scored as a fail and hide here otherwise.
    const errored = report.cases.flatMap((c) => c.runs.filter((r) => r.errored).map((r) => `${c.caseId}: ${r.error}`));
    expect(errored).toEqual([]);
    expect(report.score.cases).toBe(cases.length);
    expect(report.score.runs).toBe(cases.length);
    expect(report.score.confusion).toEqual({
      truePass: clean - unrelated.length,
      falseFail: unrelated.length,
      trueFail: cases.filter((c) => c.expect === 'fail').length,
      falsePass: 0,
    });
    expect(report.score.falsePassRate).toBe(0);
    expect(report.score.falseFailRate).toBe(unrelated.length / clean);
    expect(report.score.flakyCases).toEqual([]);
    expect(report.score.costUsd).toBeCloseTo(cases.length * 0.01);
    expect(report.settings).toEqual({ repeat: 1, concurrency: 4, timeoutMs: 60_000, retries: 0 });

    expect(markdown).toContain('False-pass rate: 0.0%');
    expect(markdown).toContain(`Cost: $${(cases.length * 0.01).toFixed(2)}`);
    expect(markdown).toContain(`| ${unrelated[0].id} | ${unrelated[0].bugs.join(', ')} | pass | 1 of 1 | Found a problem |`);
    expect(lines.some((l) => l.startsWith('Report: '))).toBe(true);

    // The agent must not learn which bug is planted from its prompt.
    const sent = prompts();
    expect(sent).toHaveLength(cases.length);
    for (const prompt of sent) for (const bug of BUGS) expect(prompt).not.toContain(bug.id);
  }, 120_000);

  it('reports false passes when the agent passes a broken app', async () => {
    setFake('always-pass');
    const outDir = join(fakeDir, 'out');
    const { io } = quietIo();
    const code = await main(['--yes', '--case', 'login-success.unrelated-bug,contact-form.always-fails', '--out', outDir], io);
    expect(code).toBe(0);

    const { report, markdown } = readReport(outDir);
    expect(report.score.confusion).toEqual({ truePass: 1, falseFail: 0, trueFail: 0, falsePass: 1 });
    expect(report.score.falsePassRate).toBe(1);
    expect(report.score.falseFailRate).toBe(0);
    expect(markdown).toContain('## Wrong verdicts');
    expect(markdown).toContain('| contact-form.always-fails | contact-error | fail | 1 of 1 |');
  }, 60_000);

  it('finds flaky cases when the verdict changes across repeats', async () => {
    setFake('alternate');
    const outDir = join(fakeDir, 'out');
    const { io } = quietIo();
    const code = await main(['--yes', '--case', 'cart-remove.clean', '--repeat', '2', '--concurrency', '1', '--out', outDir], io);
    expect(code).toBe(0);

    const { report, markdown } = readReport(outDir);
    expect(report.score.flakyCases).toEqual(['cart-remove.clean']);
    expect(report.score.falseFailRate).toBe(0.5);
    expect(markdown).toContain('| cart-remove.clean | none | pass | 1 | 1 | 0 | flaky |');
  }, 60_000);

  it('counts a crashed run as an error and a fail', async () => {
    setFake('crash');
    const outDir = join(fakeDir, 'out');
    const { io } = quietIo();
    const code = await main(['--yes', '--max-cases', '1', '--out', outDir], io);
    expect(code).toBe(0);

    const { report } = readReport(outDir);
    expect(report.score.errorRuns).toBe(1);
    expect(report.cases[0].runs[0]).toMatchObject({ verdict: 'fail', errored: true });
    expect(report.cases[0].runs[0].error).toContain('Claude exited with code 3');
  }, 60_000);

  it('rejects bad options', async () => {
    const { lines, io } = quietIo();
    expect(await main(['--repeat', '0'], io)).toBe(1);
    expect(await main(['--bogus'], io)).toBe(2);
    expect(await main(['--case', 'nope'], io)).toBe(1);
    expect(lines.join('\n')).toContain('Unknown case: nope');
  });
});
