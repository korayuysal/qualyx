import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { runClaude } from '../../claude-runner.js';

// The real runClaude against a fake `claude` first on PATH: it records what it got and answers like
// `claude --print --output-format json`, after saving a screenshot as the browser tool would.
let binDir: string;
let recordFile: string;
let shotsDir: string;
const savedPath = process.env.PATH;
const savedDbUrl = process.env.DATABASE_URL;

const FAKE_CLAUDE = (record: string) => `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
let prompt = '';
process.stdin.on('data', (d) => (prompt += d));
process.stdin.on('end', () => {
  const shot = path.join(process.cwd(), 'step-1-home.png');
  fs.writeFileSync(shot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd(), prompt }));
  const answer = { status: 'passed', steps: [{ step: 'Open home', status: 'passed' }], validations: [], screenshot: shot };
  process.stdout.write(JSON.stringify({
    type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.0123,
    result: 'Test finished.\\n' + JSON.stringify(answer),
  }));
});
`;

beforeAll(() => {
  binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qualyx-fake-claude-'));
  shotsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qualyx-run-shots-'));
  recordFile = path.join(binDir, 'record.json');
  fs.writeFileSync(path.join(binDir, 'claude'), FAKE_CLAUDE(recordFile), { mode: 0o755 });
  process.env.PATH = `${binDir}${path.delimiter}${savedPath}`;
  process.env.DATABASE_URL = 'postgres://qualyx_app:hunter2@db:5432/qualyx';
});

afterAll(() => {
  process.env.PATH = savedPath;
  if (savedDbUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedDbUrl;
  fs.rmSync(binDir, { recursive: true, force: true });
  fs.rmSync(shotsDir, { recursive: true, force: true });
});

describe('runClaude with a fake claude executable', () => {
  it('runs sandboxed, returns the answer, its cost and the saved screenshot', async () => {
    const response = await runClaude('Open the home page', {
      timeout: 20_000,
      env: { MAILOSAUR_API_KEY: 'mk-123', MAILOSAUR_SERVER_ID: 'abcd1234' },
      screenshotDir: shotsDir,
      blockPrivateNetwork: true,
    });
    const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));

    // Answer and cost
    expect(response.status).toBe('passed');
    expect(response.steps).toEqual([{ step: 'Open home', status: 'passed' }]);
    expect(response.costUsd).toBe(0.0123);

    // Environment: no inherited secrets, explicit extras present
    expect(record.env).not.toHaveProperty('DATABASE_URL');
    expect(record.env.MAILOSAUR_API_KEY).toBe('mk-123');
    expect(record.env.PATH).toBe(process.env.PATH);
    expect(record.env.NO_COLOR).toBe('1');

    // Arguments: browser via MCP, shell denied, prompt on stdin
    const argv: string[] = record.argv;
    const mcp = JSON.parse(argv[argv.indexOf('--mcp-config') + 1]);
    expect(Object.keys(mcp.mcpServers).sort()).toEqual(['mailosaur', 'playwright']);
    expect(mcp.mcpServers.playwright.args).toContain('--blocked-origins');
    expect(argv[argv.indexOf('--disallowedTools') + 1].split(',')).toContain('Bash');
    expect(argv).not.toContain('--dangerously-skip-permissions');
    expect(record.prompt).toBe('Open the home page');

    // Screenshot kept in the run folder; the temporary work dir is gone
    expect(response.screenshot).toBe(path.join(shotsDir, 'step-1-home.png'));
    expect(fs.existsSync(response.screenshot as string)).toBe(true);
    expect(fs.existsSync(record.cwd)).toBe(false);
  });
});
