import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Command } from 'commander';
import { installAgentSkill, checkHookInput, HOOK_COMMAND } from '../../../cli/commands/agent.js';
import { createCli } from '../../../cli/index.js';

const TEMPLATE_DIR = resolve(__dirname, '../../../../templates/agent-skill');
const template = (file: string) => readFileSync(join(TEMPLATE_DIR, file), 'utf-8');

const VALID_CONFIG = `organization:
  name: Test
apps:
  - name: web
    url: https://example.com
    rules:
      - id: home
        name: Home loads
        steps:
          - Open the home page
`;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qualyx-agent-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('installAgentSkill', () => {
  it('writes the skill for .agents and .claude', () => {
    const result = installAgentSkill({ dir });

    for (const root of ['.agents/skills/qualyx', '.claude/skills/qualyx']) {
      expect(readFileSync(join(dir, root, 'SKILL.md'), 'utf-8')).toBe(template('SKILL.md'));
      expect(readFileSync(join(dir, root, 'reference.md'), 'utf-8')).toBe(template('reference.md'));
    }
    expect(result.written).toHaveLength(4);
    expect(result.skipped).toEqual([]);
    expect(existsSync(join(dir, '.claude/settings.json'))).toBe(false);
  });

  it('writes once when .claude/skills links to .agents/skills', () => {
    mkdirSync(join(dir, '.agents/skills'), { recursive: true });
    mkdirSync(join(dir, '.claude'));
    symlinkSync('../.agents/skills', join(dir, '.claude/skills'));

    const result = installAgentSkill({ dir });

    expect(result.written).toHaveLength(2);
    expect(result.skipped).toEqual([]);
    expect(readFileSync(join(dir, '.claude/skills/qualyx/SKILL.md'), 'utf-8')).toBe(template('SKILL.md'));
  });

  it('keeps edited skill files unless forced', () => {
    installAgentSkill({ dir });
    const skill = join(dir, '.agents/skills/qualyx/SKILL.md');
    writeFileSync(skill, 'my edits');

    const kept = installAgentSkill({ dir });
    expect(kept.written).toEqual([]);
    expect(kept.skipped).toHaveLength(4);
    expect(readFileSync(skill, 'utf-8')).toBe('my edits');

    const forced = installAgentSkill({ dir, force: true });
    expect(forced.written).toHaveLength(4);
    expect(readFileSync(skill, 'utf-8')).toBe(template('SKILL.md'));
  });

  it('adds the hook once and keeps other settings', () => {
    const settingsPath = join(dir, '.claude/settings.json');
    mkdirSync(join(dir, '.claude'));
    const existing = {
      permissions: { allow: ['Bash(npm test)'] },
      hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }] },
    };
    writeFileSync(settingsPath, JSON.stringify(existing));

    expect(installAgentSkill({ dir, hook: true }).hookAdded).toBe(true);
    expect(installAgentSkill({ dir, hook: true }).hookAdded).toBe(false);

    const settings = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    expect(settings.permissions).toEqual(existing.permissions);
    expect(settings.hooks.PostToolUse).toEqual([
      existing.hooks.PostToolUse[0],
      { matcher: 'Edit|Write|MultiEdit', hooks: [{ type: 'command', command: HOOK_COMMAND }] },
    ]);
  });

  it('creates settings.json when there is none', () => {
    installAgentSkill({ dir, hook: true });
    const settings = JSON.parse(readFileSync(join(dir, '.claude/settings.json'), 'utf-8'));
    expect(settings.hooks.PostToolUse[0].hooks[0].command).toBe(HOOK_COMMAND);
  });

  it('refuses to overwrite a settings.json that is not JSON', () => {
    const settingsPath = join(dir, '.claude/settings.json');
    mkdirSync(join(dir, '.claude'));
    writeFileSync(settingsPath, '{ not json');

    expect(() => installAgentSkill({ dir, hook: true })).toThrow(/not valid JSON/);
    expect(readFileSync(settingsPath, 'utf-8')).toBe('{ not json');
  });
});

describe('checkHookInput', () => {
  const event = (filePath: string) => JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: filePath } });

  it('passes edits to other files without reading them', () => {
    expect(checkHookInput(event(join(dir, 'app.ts')))).toEqual({ exitCode: 0 });
  });

  it('passes input it cannot read', () => {
    expect(checkHookInput('not json')).toEqual({ exitCode: 0 });
    expect(checkHookInput('{}')).toEqual({ exitCode: 0 });
    expect(checkHookInput(event(join(dir, 'qualyx.yml')))).toEqual({ exitCode: 0 });
  });

  it('passes a valid config', () => {
    const path = join(dir, 'qualyx.yml');
    writeFileSync(path, VALID_CONFIG);
    expect(checkHookInput(event(path))).toEqual({ exitCode: 0 });
  });

  it('blocks an invalid config with the errors', () => {
    const path = join(dir, '.qualyx.yaml');
    writeFileSync(path, VALID_CONFIG.replace('https://example.com', 'not-a-url'));

    const result = checkHookInput(event(path));

    expect(result.exitCode).toBe(2);
    expect(result.message).toContain('.qualyx.yaml is not a valid Qualyx config');
    expect(result.message).toContain('apps.0.url');
  });

  it('names unset variables so the agent keeps the reference', () => {
    const path = join(dir, 'qualyx.yml');
    writeFileSync(path, VALID_CONFIG.replace('https://example.com', '${QUALYX_TEST_UNSET_URL}'));

    const result = checkHookInput(event(path));

    expect(result.exitCode).toBe(2);
    expect(result.message).toContain('Not set in this shell: QUALYX_TEST_UNSET_URL.');
    expect(result.message).toContain('keep the ${VAR} reference');
  });

  it('does not mention variables when all are set', () => {
    const path = join(dir, 'qualyx.yml');
    writeFileSync(path, VALID_CONFIG.replace('name: Test', 'name: ${HOME}').replace('https://example.com', 'nope'));

    expect(checkHookInput(event(path)).message).not.toContain('Not set in this shell');
  });

  it('blocks a config that is not YAML', () => {
    const path = join(dir, 'qualyx.yml');
    writeFileSync(path, 'apps: [unclosed');
    expect(checkHookInput(event(path)).exitCode).toBe(2);
  });
});

describe('skill content', () => {
  function findCommand(program: Command, words: string[]): Command | undefined {
    let command: Command | undefined = program;
    for (const word of words) {
      command = command?.commands.find((c) => c.name() === word);
    }
    return command;
  }

  it('only uses commands and flags the CLI has', () => {
    const program = createCli();
    const usages = [...template('SKILL.md').matchAll(/`qualyx ([^`]+)`/g)].map((m) => m[1]);
    expect(usages.length).toBeGreaterThan(5);

    for (const usage of usages) {
      const tokens = usage.split(/\s+/);
      const words = tokens.filter((t) => /^[a-z][a-z-]*$/.test(t));
      const flags = tokens.filter((t) => t.startsWith('--'));

      // Words after the subcommand path are arguments, so take the longest known path.
      let command: Command | undefined;
      for (let n = words.length; n > 0 && !command; n--) command = findCommand(program, words.slice(0, n));
      expect(command, usage).toBeDefined();

      const known = command!.options.map((o) => o.long);
      for (const flag of flags) expect(known, `${usage}: ${flag}`).toContain(flag);
    }
  });
});
