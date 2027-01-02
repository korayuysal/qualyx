import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type {
  ClaudeRunnerOptions,
  ClaudeResponse,
  PerformanceMetrics,
  TestStatus,
  StepResult,
  ValidationResult,
} from './types/index.js';

export class ClaudeRunnerError extends Error {
  constructor(
    message: string,
    public readonly exitCode?: number,
    public readonly stderr?: string
  ) {
    super(message);
    this.name = 'ClaudeRunnerError';
  }
}

const DEFAULT_OPTIONS: ClaudeRunnerOptions = {
  timeout: 60000,
  headless: true,
  retries: 2,
  dryRun: false,
};

/**
 * The only variables of our environment the Claude process gets (compared upper-cased, plus LC_*).
 * The agent browses untrusted pages, so database URLs, auth secrets and tokens must never reach it.
 */
export const CLAUDE_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  // OS basics (USER: macOS keychain, where `claude login` keeps its credentials)
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'TZ', 'TMPDIR', 'TMP', 'TEMP',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  // Claude Code
  'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL', 'CLAUDE_CONFIG_DIR',
  'DISABLE_AUTOUPDATER', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  // Corporate proxies and CAs
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS',
  // Where the Playwright browsers are installed
  'PLAYWRIGHT_BROWSERS_PATH',
]);

/** Build the Claude process environment: the allowlist, then the caller's explicit extras. */
export function buildClaudeEnv(
  extraEnv: Record<string, string> = {},
  parentEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(parentEnv)) {
    const upper = name.toUpperCase();
    if (value !== undefined && (CLAUDE_ENV_ALLOWLIST.has(upper) || upper.startsWith('LC_'))) {
      env[name] = value;
    }
  }
  return { ...env, ...extraEnv, NO_COLOR: '1' };
}

/** Playwright MCP tools the agent may use (@playwright/mcp 0.0.86). Not file upload/drop or run-code. */
export const BROWSER_TOOLS = [
  'browser_navigate',
  'browser_navigate_back',
  'browser_snapshot',
  'browser_find',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_press_key',
  'browser_select_option',
  'browser_hover',
  'browser_drag',
  'browser_handle_dialog',
  'browser_wait_for',
  'browser_take_screenshot',
  'browser_tabs',
  'browser_resize',
  'browser_emulate_media',
  'browser_close',
  'browser_console_messages',
  'browser_network_requests',
  'browser_network_request',
  'browser_evaluate', // runs in the page, not in Node: needed for performance metrics
].map((tool) => `mcp__playwright__${tool}`);

export const MAILOSAUR_TOOLS = ['mcp__mailosaur__search_messages', 'mcp__mailosaur__get_message'];

/** Denied even if a future CLI version brings them back: shell, files, web access outside the browser, sub-agents. */
export const DISALLOWED_TOOLS = [
  'Bash',
  'PowerShell',
  'Read',
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'Task',
  'Agent',
  'Skill',
  'mcp__playwright__browser_run_code_unsafe',
  'mcp__playwright__browser_file_upload',
  'mcp__playwright__browser_drop',
];

/**
 * Hosts the hosted worker's browser must not reach: loopback, private ranges, link-local (cloud metadata)
 * and the compose services. Playwright globs, matched on host:port. Defence in depth only: DNS names
 * that resolve to these addresses and redirects get through, so the host firewall is the real boundary.
 */
export const PRIVATE_NETWORK_BLOCKLIST = [
  'localhost', 'localhost:*', '127.*', '0.0.0.0', '0.0.0.0:*',
  '10.*', '192.168.*', ...Array.from({ length: 16 }, (_, i) => `172.${16 + i}.*`), '169.254.*', '100.100.100.200',
  '[::1]', '[::1]:*', '[::]', '[::]:*', '[fc*', '[fd*', '[fe80:*', '[::ffff:*',
  'metadata.google.internal', 'metadata.google.internal:*', 'host.docker.internal', 'host.docker.internal:*',
  'db', 'db:*', 'web', 'web:*', 'worker', 'worker:*', 'qualyx-web', 'qualyx-web:*',
];

export interface McpServerConfig {
  command: string;
  args: string[];
}

export interface McpConfig {
  mcpServers: Record<string, McpServerConfig>;
}

const require = createRequire(import.meta.url);

/** Run the pinned @playwright/mcp from our own dependencies: nothing is downloaded at run time. */
function playwrightMcpCli(): string {
  return path.join(path.dirname(require.resolve('@playwright/mcp/package.json')), 'cli.js');
}

export function buildMcpConfig(opts: {
  outputDir: string;
  headless: boolean;
  blockPrivateNetwork?: boolean;
  mailosaur?: boolean;
}): McpConfig {
  const playwrightArgs = [
    playwrightMcpCli(),
    '--browser', 'chromium',
    '--isolated',
    '--no-webmcp',
    '--output-dir', opts.outputDir,
    '--file-paths', 'absolute',
  ];
  if (opts.headless) playwrightArgs.push('--headless');
  if (opts.blockPrivateNetwork) {
    playwrightArgs.push('--blocked-origins', PRIVATE_NETWORK_BLOCKLIST.join(';'), '--block-service-workers');
  }
  const config: McpConfig = {
    mcpServers: { playwright: { command: process.execPath, args: playwrightArgs } },
  };
  if (opts.mailosaur) {
    // Started by Claude Code with its environment, so it gets MAILOSAUR_API_KEY; the agent does not.
    config.mcpServers.mailosaur = {
      command: process.execPath,
      args: [fileURLToPath(new URL('./mailosaur-mcp.js', import.meta.url))],
    };
  }
  return config;
}

/** USD cap for one Claude attempt, from QUALYX_MAX_TEST_BUDGET_USD. Empty, invalid or <= 0 means no cap. */
export function maxTestBudgetUsd(env: Record<string, string | undefined> = process.env): number | undefined {
  const raw = env.QUALYX_MAX_TEST_BUDGET_USD?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Claude Code CLI arguments: browser tools only, everything else denied, no permission prompts. */
export function buildClaudeArgs(mcpConfig: McpConfig, opts: { maxBudgetUsd?: number } = {}): string[] {
  const allowed = [...BROWSER_TOOLS, ...(mcpConfig.mcpServers.mailosaur ? MAILOSAUR_TOOLS : [])];
  return [
    '--print',
    '--output-format', 'json',
    '--mcp-config', JSON.stringify(mcpConfig),
    '--strict-mcp-config',
    '--tools', '', // no built-in tools at all
    '--allowedTools', allowed.join(','),
    '--disallowedTools', DISALLOWED_TOOLS.join(','),
    '--permission-mode', 'dontAsk', // allowed tools run, anything else is denied without asking
    '--no-session-persistence',
    ...(opts.maxBudgetUsd !== undefined ? ['--max-budget-usd', String(opts.maxBudgetUsd)] : []),
  ];
}

const METRIC_KEYS = [
  'pageLoadTime',
  'domContentLoaded',
  'firstContentfulPaint',
  'largestContentfulPaint',
  'timeToInteractive',
  'totalRequestCount',
  'totalTransferSize',
] as const;

/** Keep only known metric keys with finite, non-negative numbers: the answer comes from an agent that reads untrusted pages. */
export function parsePerformanceMetrics(value: unknown): PerformanceMetrics | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const metrics: PerformanceMetrics = {};
  for (const key of METRIC_KEYS) {
    const v = (value as Record<string, unknown>)[key];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) metrics[key] = v;
  }
  return Object.keys(metrics).length > 0 ? metrics : undefined;
}

/**
 * Parse the test answer from Claude's text.
 * Claude may output additional text before/after the JSON, so we need to extract it.
 */
export function parseClaudeResponse(output: string): ClaudeResponse {
  // From the first "{" to the last "}", if "status" is in between. indexOf, not a regex: the text comes from the
  // agent, which reads untrusted pages, and a backtracking regex could take very long on a crafted answer.
  const start = output.indexOf('{');
  const end = output.lastIndexOf('}');
  const candidate = start >= 0 && end > start ? output.slice(start, end + 1) : '';
  const jsonMatch = candidate.includes('"status"') ? [candidate] : null;

  if (!jsonMatch) {
    // If no valid JSON found, treat it as a failure
    return {
      status: 'failed',
      steps: [],
      validations: [],
      error: `Could not parse Claude response. Raw output: ${output.slice(0, 500)}...`,
    };
  }

  try {
    const parsed = JSON.parse(jsonMatch[0]);

    // Validate the response structure
    const response: ClaudeResponse = {
      status: parsed.status === 'passed' ? 'passed' : 'failed',
      steps: Array.isArray(parsed.steps) ? parsed.steps : [],
      validations: Array.isArray(parsed.validations) ? parsed.validations : [],
      error: parsed.error,
      screenshot: parsed.screenshot,
    };
    const metrics = parsePerformanceMetrics(parsed.performanceMetrics);
    if (metrics) response.metrics = metrics;

    return response;
  } catch (error) {
    return {
      status: 'failed',
      steps: [],
      validations: [],
      error: `Failed to parse JSON response: ${error instanceof Error ? error.message : 'Unknown error'}`,
    };
  }
}

const BUDGET_STOP_SUBTYPE = 'error_max_budget_usd';

/** Parse `claude --output-format json` output: the answer is in `result`, the cost in `total_cost_usd`. */
export function parseClaudeOutput(stdout: string): ClaudeResponse {
  let envelope: Record<string, unknown>;
  try {
    envelope = JSON.parse(stdout.trim());
  } catch {
    return parseClaudeResponse(stdout);
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || envelope.type !== 'result') {
    return parseClaudeResponse(stdout);
  }

  const result = typeof envelope.result === 'string' ? envelope.result : '';
  const cost = envelope.total_cost_usd;
  const costUsd = typeof cost === 'number' && Number.isFinite(cost) ? cost : undefined;
  let response: ClaudeResponse;
  if (envelope.subtype === BUDGET_STOP_SUBTYPE) {
    const spent = costUsd !== undefined ? ` after spending $${costUsd.toFixed(2)}` : '';
    response = {
      status: 'failed',
      steps: [],
      validations: [],
      budgetExceeded: true,
      error: `Budget exceeded: Claude stopped${spent} (QUALYX_MAX_TEST_BUDGET_USD).`,
    };
  } else if (envelope.is_error) {
    response = {
      status: 'failed',
      steps: [],
      validations: [],
      error: `Claude Code failed: ${result.slice(0, 500) || String(envelope.subtype ?? 'unknown error')}`,
    };
  } else {
    response = parseClaudeResponse(result);
  }
  return costUsd !== undefined ? { ...response, costUsd } : response;
}

const IMAGE_FILE = /\.(png|jpe?g|webp)$/i;

function listImages(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((f) => IMAGE_FILE.test(f))
    .map((f) => path.join(dir, f))
    .filter((f) => fs.statSync(f).isFile());
}

/** Copy without overwriting: parallel tests of a run share the folder and may pick the same names. */
function copyToUniqueName(file: string, dir: string): string {
  const ext = path.extname(file);
  const base = path.basename(file, ext);
  for (let n = 1; ; n++) {
    const dest = path.join(dir, n === 1 ? `${base}${ext}` : `${base}-${n}${ext}`);
    try {
      fs.copyFileSync(file, dest, fs.constants.COPYFILE_EXCL);
      return dest;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}

/**
 * The browser saves screenshots in the run's work dir, which is deleted afterwards. Copy them to
 * `screenshotDir` (the worker's run folder) and point `screenshot` at the copy; without one, inline
 * the reported screenshot as base64, as the HTML report expects.
 */
export function collectScreenshots(
  response: ClaudeResponse,
  workDir: string,
  screenshotDir?: string,
): ClaudeResponse {
  const realWorkDir = fs.realpathSync(workDir);
  const copies = new Map<string, string>();
  if (screenshotDir) {
    fs.mkdirSync(screenshotDir, { recursive: true });
    for (const file of listImages(realWorkDir)) copies.set(file, copyToUniqueName(file, screenshotDir));
  }

  const reported = response.screenshot?.trim();
  if (!reported || reported.length > 1024 || !IMAGE_FILE.test(reported)) return response;
  let source: string;
  try {
    source = fs.realpathSync(path.resolve(realWorkDir, reported));
  } catch {
    return response;
  }
  const rel = path.relative(realWorkDir, source);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return response;

  if (screenshotDir) {
    return { ...response, screenshot: copies.get(source) ?? response.screenshot };
  }
  return { ...response, screenshot: fs.readFileSync(source).toString('base64') };
}

/**
 * Run Claude Code CLI with the given prompt.
 */
export async function runClaude(
  prompt: string,
  options: Partial<ClaudeRunnerOptions> = {}
): Promise<ClaudeResponse> {
  const opts = { ...DEFAULT_OPTIONS, ...options };

  if (opts.dryRun) {
    // In dry-run mode, return a mock response
    return {
      status: 'skipped',
      steps: [],
      validations: [],
      error: 'Dry run - no execution performed',
    };
  }

  opts.signal?.throwIfAborted();
  const extraEnv = opts.env ?? {};
  // Claude's working dir and the browser's only writable folder (screenshots, snapshots).
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qualyx-claude-'));
  const maxBudgetUsd = opts.maxBudgetUsd ?? maxTestBudgetUsd();
  try {
    const args = buildClaudeArgs(
      buildMcpConfig({
        outputDir: workDir,
        headless: opts.headless,
        blockPrivateNetwork: opts.blockPrivateNetwork,
        mailosaur: Boolean(extraEnv.MAILOSAUR_API_KEY && extraEnv.MAILOSAUR_SERVER_ID),
      }),
      { maxBudgetUsd },
    );
    const output = await executeClaudeProcess(args, prompt, opts.timeout, workDir, opts.signal, extraEnv);
    return collectScreenshots(parseClaudeOutput(output), workDir, opts.screenshotDir);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Execute the Claude Code CLI process and capture output.
 * Uses stdin to pass the prompt for better handling of long prompts.
 */
async function executeClaudeProcess(
  args: string[],
  prompt: string,
  timeout: number,
  cwd: string,
  signal?: AbortSignal,
  extraEnv: Record<string, string> = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let isResolved = false;

    const claude = spawn('claude', args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildClaudeEnv(extraEnv),
    });

    const timeoutId = setTimeout(() => {
      if (!isResolved) {
        isResolved = true;
        claude.kill('SIGTERM');
        reject(new ClaudeRunnerError(`Claude execution timed out after ${timeout}ms`));
      }
    }, timeout);

    const onAbort = () => {
      if (!isResolved) {
        isResolved = true;
        clearTimeout(timeoutId);
        claude.kill('SIGTERM');
        reject(new ClaudeRunnerError('Claude execution aborted'));
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    claude.on('close', () => signal?.removeEventListener('abort', onAbort));

    // Write prompt to stdin and close it
    claude.stdin.write(prompt);
    claude.stdin.end();

    claude.stdout.on('data', (data: Buffer) => {
      stdout += data.toString();
    });

    claude.stderr.on('data', (data: Buffer) => {
      stderr += data.toString();
    });

    claude.on('error', (error) => {
      if (!isResolved) {
        isResolved = true;
        clearTimeout(timeoutId);

        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(
            new ClaudeRunnerError(
              'Claude Code CLI not found. Please install it with: npm install -g @anthropic-ai/claude-code'
            )
          );
        } else {
          reject(new ClaudeRunnerError(`Failed to spawn Claude process: ${error.message}`));
        }
      }
    });

    claude.on('close', (code) => {
      if (!isResolved) {
        isResolved = true;
        clearTimeout(timeoutId);

        if (code !== 0 && !stdout) {
          // Process failed without output
          reject(
            new ClaudeRunnerError(
              `Claude exited with code ${code}`,
              code ?? undefined,
              stderr
            )
          );
        } else {
          // Process completed (may have non-zero exit but still produced output)
          resolve(stdout);
        }
      }
    });
  });
}

/**
 * Check if Claude Code CLI is available.
 */
export async function isClaudeAvailable(): Promise<boolean> {
  return new Promise((resolve) => {
    const claude = spawn('claude', ['--version'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    claude.on('error', () => {
      resolve(false);
    });

    claude.on('close', (code) => {
      resolve(code === 0);
    });
  });
}

/**
 * Get Claude Code CLI version.
 */
export async function getClaudeVersion(): Promise<string | null> {
  return new Promise((resolve) => {
    let stdout = '';

    const claude = spawn('claude', ['--version'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    claude.stdout.on('data', (data: Buffer) => {
      stdout += data.toString();
    });

    claude.on('error', () => {
      resolve(null);
    });

    claude.on('close', (code) => {
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        resolve(null);
      }
    });
  });
}

/**
 * Create a mock response for testing purposes.
 */
export function createMockResponse(
  status: TestStatus,
  steps: StepResult[] = [],
  validations: ValidationResult[] = [],
  error?: string
): ClaudeResponse {
  return {
    status,
    steps,
    validations,
    error,
  };
}
