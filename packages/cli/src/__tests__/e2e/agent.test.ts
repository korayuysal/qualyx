import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = 'npx tsx packages/cli/src/index.ts';

describe('E2E: qualyx agent', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'qualyx-agent-e2e-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('installs the skill and hook into a project', () => {
    const output = execSync(`${CLI} agent install --dir ${dir} --hook`, { encoding: 'utf-8' });

    expect(output).toContain('Wrote .agents/skills/qualyx/SKILL.md');
    expect(output).toContain('Added validation hook to .claude/settings.json');
    expect(existsSync(join(dir, '.claude/skills/qualyx/reference.md'))).toBe(true);
    const settings = JSON.parse(readFileSync(join(dir, '.claude/settings.json'), 'utf-8'));
    expect(settings.hooks.PostToolUse[0].hooks[0].command).toBe('npx --no-install qualyx agent hook');
  });

  it('hook feeds config errors back to the agent with exit code 2', () => {
    const configPath = join(dir, 'qualyx.yml');
    writeFileSync(configPath, 'organization:\n  name: Test\napps: []\n');
    const event = JSON.stringify({ tool_name: 'Write', tool_input: { file_path: configPath } });

    const result = spawnSync('npx', ['tsx', 'packages/cli/src/index.ts', 'agent', 'hook'], {
      input: event,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('qualyx.yml is not a valid Qualyx config');
  });

  it('hook ignores edits to other files', () => {
    const event = JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(dir, 'index.ts') } });

    const result = spawnSync('npx', ['tsx', 'packages/cli/src/index.ts', 'agent', 'hook'], {
      input: event,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });
});
