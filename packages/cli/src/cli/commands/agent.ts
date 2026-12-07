/**
 * Coding-agent support: installs the qualyx skill into a project and, optionally, a Claude Code hook that
 * validates qualyx config files whenever the agent edits one.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import chalk from 'chalk';
import { loadConfig, ConfigLoadError, DEFAULT_CONFIG_FILES } from '@qualyx/core';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Resolves from src/ or dist/ (cli/commands/) to packages/cli/templates/agent-skill/
const SKILL_TEMPLATE_DIR = resolve(__dirname, '../../../templates/agent-skill');

// .agents/skills is read by most coding agents; Claude Code reads .claude/skills.
const SKILL_DIRS = ['.agents/skills', '.claude/skills'];
const SKILL_NAME = 'qualyx';

export const HOOK_COMMAND = 'npx --no-install qualyx agent hook';
const HOOK_MATCHER = 'Edit|Write|MultiEdit';

// Exit code 2 makes Claude Code show stderr to the agent.
const HOOK_BLOCK_EXIT_CODE = 2;

export interface AgentInstallOptions {
  dir?: string;
  hook?: boolean;
  force?: boolean;
}

export interface AgentInstallResult {
  written: string[];
  skipped: string[];
  hookAdded: boolean;
  settingsPath?: string;
}

interface HookEntry {
  type?: string;
  command?: string;
}

interface HookGroup {
  matcher?: string;
  hooks?: HookEntry[];
}

interface ClaudeSettings {
  hooks?: Record<string, HookGroup[] | undefined>;
  [key: string]: unknown;
}

/**
 * Skill folders to write, one per real directory: in many repos .claude/skills is a link to .agents/skills.
 */
function skillTargets(projectDir: string): string[] {
  const seen = new Set<string>();
  const targets: string[] = [];
  for (const dir of SKILL_DIRS) {
    const parent = resolve(projectDir, dir);
    const key = existsSync(parent) ? realpathSync(parent) : parent;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push(join(parent, SKILL_NAME));
  }
  return targets;
}

function addHook(settingsPath: string): boolean {
  let settings: ClaudeSettings = {};
  if (existsSync(settingsPath)) {
    const raw = readFileSync(settingsPath, 'utf-8');
    try {
      settings = JSON.parse(raw) as ClaudeSettings;
    } catch {
      throw new Error(`${settingsPath} is not valid JSON; fix it and run again`);
    }
  }

  const hooks = (settings.hooks ??= {});
  const groups = (hooks.PostToolUse ??= []);
  const present = groups.some((group) => group.hooks?.some((hook) => hook.command === HOOK_COMMAND));
  if (present) return false;

  groups.push({ matcher: HOOK_MATCHER, hooks: [{ type: 'command', command: HOOK_COMMAND }] });
  mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf-8');
  return true;
}

export function installAgentSkill(options: AgentInstallOptions = {}): AgentInstallResult {
  const projectDir = resolve(options.dir ?? '.');
  const files = readdirSync(SKILL_TEMPLATE_DIR);
  const result: AgentInstallResult = { written: [], skipped: [], hookAdded: false };

  for (const target of skillTargets(projectDir)) {
    mkdirSync(target, { recursive: true });
    for (const file of files) {
      const dest = join(target, file);
      if (existsSync(dest) && !options.force) {
        result.skipped.push(dest);
        continue;
      }
      writeFileSync(dest, readFileSync(join(SKILL_TEMPLATE_DIR, file), 'utf-8'), 'utf-8');
      result.written.push(dest);
    }
  }

  if (options.hook) {
    result.settingsPath = resolve(projectDir, '.claude/settings.json');
    result.hookAdded = addHook(result.settingsPath);
  }

  return result;
}

export async function runAgentInstall(options: AgentInstallOptions = {}): Promise<void> {
  const projectDir = resolve(options.dir ?? '.');
  let result: AgentInstallResult;
  try {
    result = installAgentSkill(options);
  } catch (error) {
    console.log();
    console.log(chalk.red(`  Error: ${error instanceof Error ? error.message : String(error)}`));
    console.log();
    process.exit(1);
  }

  const show = (path: string) => relative(projectDir, path) || path;
  console.log();
  for (const path of result.written) console.log(chalk.green(`  ✓ Wrote ${show(path)}`));
  for (const path of result.skipped) console.log(chalk.yellow(`  - Kept existing ${show(path)}`));
  if (result.skipped.length > 0) console.log(chalk.gray('    Use --force to overwrite'));

  if (result.settingsPath) {
    const settings = show(result.settingsPath);
    console.log(
      result.hookAdded
        ? chalk.green(`  ✓ Added validation hook to ${settings}`)
        : chalk.gray(`  - Validation hook already in ${settings}`)
    );
  }

  console.log();
  console.log(chalk.gray('  Coding agents in this project can now write and run Qualyx tests.'));
  if (!options.hook) {
    console.log(chalk.gray('  Add --hook to validate qualyx.yml after every Claude Code edit.'));
  }
  console.log();
}

/**
 * Checks one Claude Code PostToolUse event. Only edits to a qualyx config file are validated; anything else,
 * including input that cannot be read, passes so the hook never gets in the agent's way.
 */
export function checkHookInput(raw: string): { exitCode: number; message?: string } {
  let filePath: unknown;
  try {
    filePath = (JSON.parse(raw) as { tool_input?: { file_path?: unknown } }).tool_input?.file_path;
  } catch {
    return { exitCode: 0 };
  }
  if (typeof filePath !== 'string' || !DEFAULT_CONFIG_FILES.includes(basename(filePath))) {
    return { exitCode: 0 };
  }
  if (!existsSync(filePath)) return { exitCode: 0 };

  try {
    loadConfig(filePath);
    return { exitCode: 0 };
  } catch (error) {
    if (!(error instanceof ConfigLoadError)) throw error;
    let message = `${basename(filePath)} is not a valid Qualyx config. ${error.message}\nFix it, then run \`qualyx validate\`.`;
    const unset = unsetEnvVars(readFileSync(filePath, 'utf-8'));
    if (unset.length > 0) {
      // A field like `url: ${APP_URL}` fails when the variable is only set where tests run; the agent must
      // not "fix" that by writing the real value into the file.
      message +=
        `\nNot set in this shell: ${unset.join(', ')}. An error on a field that uses one of these may only mean ` +
        'the variable is missing here: keep the ${VAR} reference and tell the user to set it.';
    }
    return { exitCode: HOOK_BLOCK_EXIT_CODE, message };
  }
}

function unsetEnvVars(content: string): string[] {
  const names = [...content.matchAll(/\$\{([^}]+)\}/g)].map((match) => match[1]);
  return [...new Set(names)].filter((name) => process.env[name] === undefined);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf-8');
}

export async function runAgentHook(): Promise<void> {
  const { exitCode, message } = checkHookInput(await readStdin());
  if (message) process.stderr.write(`${message}\n`);
  process.exit(exitCode);
}
