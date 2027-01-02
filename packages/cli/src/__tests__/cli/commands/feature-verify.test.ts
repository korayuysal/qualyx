import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';
import { runFeatureVerify } from '../../../cli/commands/feature-verify.js';

// The real feature-verify path against a fake `claude` first on PATH. It answers `--version` at once
// (isClaudeAvailable never closes stdin), otherwise prints the answer saved in answer.txt.
let binDir: string;
const savedPath = process.env.PATH;
const savedEnv = {
  JIRA_BASE_URL: process.env.JIRA_BASE_URL,
  JIRA_EMAIL: process.env.JIRA_EMAIL,
  JIRA_API_TOKEN: process.env.JIRA_API_TOKEN,
};

const FAKE_CLAUDE = (answerFile: string) => `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('0.0.0'); process.exit(0); }
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({
    type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.01,
    result: 'Done.\\n' + fs.readFileSync(${JSON.stringify(answerFile)}, 'utf8'),
  }));
});
`;

const ISSUE = { key: 'PROJ-1', fields: { summary: 'Login', status: { name: 'Open' }, description: 'Login works' } };
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const COLOR_CODES = new RegExp(`${ESC}\\[[0-9;]*m`, 'g');

function setAnswer(answer: unknown): void {
  fs.writeFileSync(path.join(binDir, 'answer.txt'), JSON.stringify(answer));
}

beforeAll(() => {
  binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qualyx-fv-claude-'));
  fs.writeFileSync(path.join(binDir, 'claude'), FAKE_CLAUDE(path.join(binDir, 'answer.txt')), { mode: 0o755 });
  process.env.PATH = `${binDir}${path.delimiter}${savedPath}`;
  process.env.JIRA_BASE_URL = 'http://localhost:9';
  process.env.JIRA_EMAIL = 'qa@example.test';
  process.env.JIRA_API_TOKEN = 'token';
});

afterAll(() => {
  process.env.PATH = savedPath;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(binDir, { recursive: true, force: true });
});

describe('qualyx feature-verify results', () => {
  let logs: string[];
  let exit: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.join(' '));
    });
    exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(ISSUE), { status: 200 })));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const run = async () => {
    await runFeatureVerify({ url: 'http://localhost:3000', jira: 'PROJ-1', verbose: true });
    return logs.join('\n').replace(COLOR_CODES, '');
  };

  it('shows each criterion, its notes, the summary and the counts', async () => {
    setAnswer({
      status: 'failed',
      verifications: [
        { criterion: 'Login button visible', status: 'passed', notes: 'Found' },
        { criterion: 'Error shown on bad password', status: 'failed', notes: 'No message' },
      ],
      summary: '1 of 2 criteria met',
    });
    const out = await run();

    expect(out).toContain('PASS Login button visible');
    expect(out).toContain('FAIL Error shown on bad password');
    expect(out).toContain('Notes: No message');
    expect(out).toContain('1 of 2 criteria met');
    expect(out).toContain('Statistics: 1/2 passed, 1/2 failed');
    expect(out).toContain('VERIFICATION FAILED');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('fails when a criterion failed even if the top-level status says passed', async () => {
    setAnswer({
      status: 'passed',
      verifications: [{ criterion: 'Error shown', status: 'failed' }],
      summary: 'ok',
    });
    const out = await run();

    expect(out).toContain('VERIFICATION FAILED');
    expect(out).not.toContain('VERIFICATION PASSED');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('passes when everything passed', async () => {
    setAnswer({ status: 'passed', verifications: [{ criterion: 'A', status: 'passed' }], summary: 'All good' });
    const out = await run();

    expect(out).toContain('VERIFICATION PASSED');
    expect(out).toContain('Statistics: 1/1 passed, 0/1 failed');
    expect(exit).not.toHaveBeenCalled();
  });

  it('removes terminal control characters from the agent text', async () => {
    setAnswer({
      status: 'failed',
      verifications: [{ criterion: `Title${ESC}]0;pwned${BEL} ok`, status: 'failed', notes: `n${ESC}[2Jote` }],
      summary: `sum${BEL}mary`,
    });
    const out = await run();
    const raw = logs.join('\n').replace(COLOR_CODES, '');

    expect(raw).not.toContain(BEL);
    expect(raw).not.toContain(ESC);
    expect(out).toContain('Title]0;pwned ok');
    expect(out).toContain('summary');
  });

  it('ignores malformed entries and shows the default summary', async () => {
    setAnswer({ status: 'failed', verifications: [{ status: 'passed' }, 'x', null, { criterion: 5 }] });
    const out = await run();

    expect(out).not.toContain('Results:');
    expect(out).not.toContain('Statistics:');
    expect(out).toContain('Verification failed');

    setAnswer({ status: 'failed', verifications: 'nope', summary: '' });
    logs.length = 0;
    expect(await run()).toContain('Verification failed');
  });
});
