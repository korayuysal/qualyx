import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  buildClaudeEnv,
  buildClaudeArgs,
  buildMcpConfig,
  maxTestBudgetUsd,
  parseClaudeOutput,
  collectScreenshots,
  BROWSER_TOOLS,
  type McpConfig,
} from '../../claude-runner.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function argAfter(args: string[], flag: string): string {
  const i = args.indexOf(flag);
  expect(i, `${flag} missing`).toBeGreaterThanOrEqual(0);
  return args[i + 1];
}

describe('buildClaudeEnv', () => {
  const parent = {
    PATH: '/usr/bin',
    HOME: '/home/pwuser',
    USER: 'pwuser',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    ANTHROPIC_API_KEY: 'sk-ant-test',
    PLAYWRIGHT_BROWSERS_PATH: '/ms-playwright',
    https_proxy: 'http://proxy:3128',
    DATABASE_URL: 'postgres://qualyx_app:hunter2@db:5432/qualyx',
    AUTH_SECRET: 'auth-secret',
    QUALYX_API_KEY: 'qk',
    JIRA_API_TOKEN: 'jira',
    PLAYWRIGHT_MCP_ALLOW_UNRESTRICTED_FILE_ACCESS: 'true',
  };

  it('keeps only allowlisted variables: no database URL, auth secret or tokens', () => {
    const env = buildClaudeEnv({}, parent);

    expect(env).not.toHaveProperty('DATABASE_URL');
    expect(env).not.toHaveProperty('AUTH_SECRET');
    expect(env).not.toHaveProperty('QUALYX_API_KEY');
    expect(env).not.toHaveProperty('JIRA_API_TOKEN');
    expect(env).not.toHaveProperty('PLAYWRIGHT_MCP_ALLOW_UNRESTRICTED_FILE_ACCESS');
    expect(env).toMatchObject({
      PATH: '/usr/bin',
      HOME: '/home/pwuser',
      USER: 'pwuser',
      LC_ALL: 'C.UTF-8',
      ANTHROPIC_API_KEY: 'sk-ant-test',
      PLAYWRIGHT_BROWSERS_PATH: '/ms-playwright',
      https_proxy: 'http://proxy:3128',
      NO_COLOR: '1',
    });
  });

  it('adds the explicit extra environment (test secrets for the agent)', () => {
    const env = buildClaudeEnv({ MAILOSAUR_API_KEY: 'mk', MAILOSAUR_SERVER_ID: 'abcd1234' }, parent);
    expect(env.MAILOSAUR_API_KEY).toBe('mk');
    expect(env.MAILOSAUR_SERVER_ID).toBe('abcd1234');
  });

  it('matches names case-insensitively, as Windows spells them', () => {
    expect(buildClaudeEnv({}, { Path: 'C:\\Windows', SystemRoot: 'C:\\Windows' })).toMatchObject({
      Path: 'C:\\Windows',
      SystemRoot: 'C:\\Windows',
    });
  });

  it('reads process.env by default', () => {
    process.env.QUALYX_TEST_SECRET_DB = 'postgres://x';
    try {
      const env = buildClaudeEnv();
      expect(env).not.toHaveProperty('QUALYX_TEST_SECRET_DB');
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      delete process.env.QUALYX_TEST_SECRET_DB;
    }
  });
});

describe('buildMcpConfig and buildClaudeArgs', () => {
  const mcpOf = (args: string[]): McpConfig => JSON.parse(argAfter(args, '--mcp-config'));

  it('runs the pinned Playwright MCP server headless, isolated, writing only to the output dir', () => {
    const config = buildMcpConfig({ outputDir: '/tmp/run-1', headless: true });
    const server = config.mcpServers.playwright;

    expect(server.command).toBe(process.execPath);
    expect(server.args[0]).toMatch(/@playwright[\\/]mcp[\\/]cli\.js$/);
    expect(fs.existsSync(server.args[0])).toBe(true);
    expect(server.args).toEqual(expect.arrayContaining(['--headless', '--isolated', '--no-webmcp']));
    expect(argAfter(server.args, '--output-dir')).toBe('/tmp/run-1');
    expect(argAfter(server.args, '--browser')).toBe('chromium');
    expect(server.args).not.toContain('--allow-unrestricted-file-access');
    expect(server.args).not.toContain('--blocked-origins');
    expect(config.mcpServers).not.toHaveProperty('mailosaur');
  });

  it('opens a visible browser when not headless', () => {
    expect(buildMcpConfig({ outputDir: '/tmp/x', headless: false }).mcpServers.playwright.args).not.toContain('--headless');
  });

  it('blocks localhost, private ranges, metadata and the compose services when asked', () => {
    const args = buildMcpConfig({ outputDir: '/tmp/x', headless: true, blockPrivateNetwork: true }).mcpServers.playwright.args;
    const blocked = argAfter(args, '--blocked-origins').split(';');

    expect(blocked).toEqual(
      expect.arrayContaining(['localhost', 'localhost:*', '127.*', '10.*', '172.16.*', '172.31.*', '192.168.*', '169.254.*', '[::1]:*', 'db:*', 'web:*']),
    );
    expect(blocked).not.toContain('172.32.*');
  });

  it('allows only the vetted browser tools and denies shell, files and web access', () => {
    const args = buildClaudeArgs(buildMcpConfig({ outputDir: '/tmp/x', headless: true }));
    const allowed = argAfter(args, '--allowedTools').split(',');
    const denied = argAfter(args, '--disallowedTools').split(',');

    expect(allowed).toEqual(BROWSER_TOOLS);
    expect(allowed.every((t) => t.startsWith('mcp__playwright__browser_'))).toBe(true);
    expect(allowed).not.toContain('mcp__playwright__browser_run_code_unsafe');
    expect(allowed).not.toContain('mcp__playwright__browser_file_upload');
    expect(denied).toEqual(
      expect.arrayContaining([
        'Bash', 'Read', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task',
        'mcp__playwright__browser_run_code_unsafe', 'mcp__playwright__browser_file_upload', 'mcp__playwright__browser_drop',
      ]),
    );
    expect(argAfter(args, '--tools')).toBe('');
    expect(argAfter(args, '--permission-mode')).toBe('dontAsk');
    expect(argAfter(args, '--output-format')).toBe('json');
    expect(args).toEqual(expect.arrayContaining(['--print', '--strict-mcp-config', '--no-session-persistence']));
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(mcpOf(args).mcpServers.playwright).toBeDefined();
  });

  it('adds the Mailosaur server and its two tools when the inbox is configured', () => {
    const args = buildClaudeArgs(buildMcpConfig({ outputDir: '/tmp/x', headless: true, mailosaur: true }));
    const server = mcpOf(args).mcpServers.mailosaur;

    expect(server.command).toBe(process.execPath);
    expect(server.args[0]).toMatch(/mailosaur-mcp\.js$/);
    expect(JSON.stringify(server)).not.toMatch(/MAILOSAUR_API_KEY/);
    expect(argAfter(args, '--allowedTools').split(',')).toEqual(
      expect.arrayContaining(['mcp__mailosaur__search_messages', 'mcp__mailosaur__get_message']),
    );
  });
});

describe('parseClaudeOutput', () => {
  const envelope = (fields: Record<string, unknown>) =>
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.4213, ...fields });

  it('takes the answer from result and the cost from total_cost_usd', () => {
    const answer = 'Done.\n```json\n{"status":"passed","steps":[{"step":"Open","status":"passed"}],"validations":[]}\n```';
    const response = parseClaudeOutput(envelope({ result: answer }));

    expect(response.status).toBe('passed');
    expect(response.steps).toHaveLength(1);
    expect(response.costUsd).toBe(0.4213);
  });

  it('fails with the CLI error, keeping the cost, when Claude Code reports an error', () => {
    const response = parseClaudeOutput(envelope({ is_error: true, result: 'Invalid API key', total_cost_usd: 0 }));

    expect(response.status).toBe('failed');
    expect(response.error).toContain('Invalid API key');
    expect(response.costUsd).toBe(0);
  });

  it('marks a budget stop, keeping the cost', () => {
    const response = parseClaudeOutput(envelope({ is_error: true, subtype: 'error_max_budget_usd', total_cost_usd: 1.52 }));
    expect(response).toMatchObject({ status: 'failed', budgetExceeded: true, costUsd: 1.52 });
    expect(response.error).toMatch(/budget exceeded/i);
  });

  it('marks a budget stop without a cost', () => {
    const response = parseClaudeOutput(
      JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true }),
    );
    expect(response.budgetExceeded).toBe(true);
    expect(response.error).toMatch(/budget exceeded/i);
    expect(response.costUsd).toBeUndefined();
  });

  it('does not mark other errors as a budget stop', () => {
    const response = parseClaudeOutput(envelope({ is_error: true, result: 'Invalid API key' }));
    expect(response.budgetExceeded).toBeUndefined();
  });

  it('fails when the answer has no JSON', () => {
    const response = parseClaudeOutput(envelope({ result: 'I could not finish.' }));
    expect(response.status).toBe('failed');
    expect(response.error).toContain('Could not parse Claude response');
    expect(response.costUsd).toBe(0.4213);
  });

  describe('keepAnswer', () => {
    const verdict = {
      status: 'failed',
      verifications: [
        { criterion: 'A', status: 'passed' },
        { criterion: 'B', status: 'failed', notes: 'No' },
      ],
      summary: '1 of 2',
    };
    const out = envelope({ result: `Done.\n${JSON.stringify(verdict)}` });

    it('returns the whole parsed answer when asked', () => {
      const response = parseClaudeOutput(out, true);
      expect(response.answer?.verifications).toHaveLength(2);
      expect(response.answer?.summary).toBe('1 of 2');
    });

    it('leaves the answer out by default', () => {
      expect(parseClaudeOutput(out)).not.toHaveProperty('answer');
    });

    it('has no answer for an error envelope or unparseable text', () => {
      expect(parseClaudeOutput(envelope({ is_error: true, result: 'boom' }), true)).not.toHaveProperty('answer');
      expect(parseClaudeOutput(envelope({ result: 'no json' }), true)).not.toHaveProperty('answer');
      expect(parseClaudeOutput(envelope({ result: '{"status": oops}' }), true)).not.toHaveProperty('answer');
    });
  });

  it('still reads plain text output, without a cost', () => {
    const response = parseClaudeOutput('noise {"status":"failed","steps":[],"validations":[],"error":"Button missing"}');
    expect(response).toMatchObject({ status: 'failed', error: 'Button missing' });
    expect(response.costUsd).toBeUndefined();
  });
});

describe('collectScreenshots', () => {
  let workDir: string;
  let shots: string;

  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qualyx-work-'));
    shots = fs.mkdtempSync(path.join(os.tmpdir(), 'qualyx-shots-'));
    fs.writeFileSync(path.join(workDir, 'step-1.png'), PNG);
    fs.writeFileSync(path.join(workDir, 'failure.png'), PNG);
    fs.writeFileSync(path.join(workDir, 'page.yml'), 'snapshot');
  });

  afterEach(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(shots, { recursive: true, force: true });
  });

  const failed = (screenshot?: string) => ({ status: 'failed' as const, steps: [], validations: [], screenshot });

  it('copies every image to the screenshot folder and points at the reported one', () => {
    const response = collectScreenshots(failed(path.join(workDir, 'failure.png')), workDir, shots);

    expect(fs.readdirSync(shots).sort()).toEqual(['failure.png', 'step-1.png']);
    expect(response.screenshot).toBe(path.join(shots, 'failure.png'));
  });

  it('does not overwrite a screenshot of an earlier test', () => {
    fs.writeFileSync(path.join(shots, 'failure.png'), 'earlier');
    const response = collectScreenshots(failed('failure.png'), workDir, shots);

    expect(fs.readFileSync(path.join(shots, 'failure.png'), 'utf8')).toBe('earlier');
    expect(response.screenshot).toBe(path.join(shots, 'failure-2.png'));
  });

  it('inlines the reported screenshot as base64 without a screenshot folder', () => {
    const response = collectScreenshots(failed(path.join(workDir, 'failure.png')), workDir);
    expect(response.screenshot).toBe(PNG.toString('base64'));
  });

  it('leaves paths outside the work dir alone', () => {
    expect(collectScreenshots(failed('/etc/passwd.png'), workDir).screenshot).toBe('/etc/passwd.png');
    expect(collectScreenshots(failed('../x.png'), workDir).screenshot).toBe('../x.png');
  });
});

describe('max budget', () => {
  const cfg = buildMcpConfig({ outputDir: '/tmp/run-1', headless: true });

  it('passes --max-budget-usd only when a budget is given', () => {
    expect(argAfter(buildClaudeArgs(cfg, { maxBudgetUsd: 1.5 }), '--max-budget-usd')).toBe('1.5');
    expect(buildClaudeArgs(cfg)).not.toContain('--max-budget-usd');
    expect(buildClaudeArgs(cfg, {})).not.toContain('--max-budget-usd');
  });

  it('reads QUALYX_MAX_TEST_BUDGET_USD, ignoring empty, invalid and non-positive values', () => {
    expect(maxTestBudgetUsd({ QUALYX_MAX_TEST_BUDGET_USD: '2' })).toBe(2);
    for (const value of [' ', 'lots', '0', '-1', undefined]) {
      expect(maxTestBudgetUsd({ QUALYX_MAX_TEST_BUDGET_USD: value })).toBeUndefined();
    }
  });
});
