import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CommanderError } from 'commander';

vi.mock('@qualyx/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qualyx/core')>();
  return {
    ...actual,
    isClaudeAvailable: vi.fn(),
    fetchJiraContext: vi.fn(),
    buildFeatureVerifyPrompt: vi.fn(),
    runClaude: vi.fn(),
  };
});

import { createCli } from '../../../cli/index.js';
import { fetchJiraContext, runClaude, isClaudeAvailable, buildFeatureVerifyPrompt } from '@qualyx/core';

async function parse(extra: string[]): Promise<{ err: string; error?: unknown }> {
  const program = createCli();
  const cmd = program.commands.find((c) => c.name() === 'feature-verify')!;
  let err = '';
  cmd.exitOverride().configureOutput({
    writeErr: (s) => {
      err += s;
    },
    writeOut: () => {},
  });
  try {
    await program.parseAsync(['node', 'qualyx', 'feature-verify', '--url', 'https://app.test', '--jira', 'PROJ-1', ...extra]);
    return { err };
  } catch (error) {
    return { err, error };
  }
}

describe('qualyx feature-verify --timeout', () => {
  beforeEach(() => {
    vi.mocked(isClaudeAvailable).mockResolvedValue(true);
    vi.mocked(fetchJiraContext).mockResolvedValue({
      key: 'PROJ-1',
      summary: 'Summary',
      status: 'Open',
      acceptanceCriteria: [],
    } as never);
    vi.mocked(buildFeatureVerifyPrompt).mockReturnValue('prompt');
    vi.mocked(runClaude).mockResolvedValue({ status: 'passed' } as never);
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it.each(['abc', '0', '-1', '5s', '1.5'])('rejects --timeout=%s before doing any work', async (value) => {
    const { err, error } = await parse([`--timeout=${value}`]);
    expect(error).toBeInstanceOf(CommanderError);
    expect((error as CommanderError).code).toBe('commander.invalidArgument');
    expect(err).toContain('Must be a positive whole number.');
    expect(fetchJiraContext).not.toHaveBeenCalled();
    expect(runClaude).not.toHaveBeenCalled();
  });

  it('passes a valid timeout to runClaude', async () => {
    const { error } = await parse(['--timeout', '60000']);
    expect(error).toBeUndefined();
    expect(runClaude).toHaveBeenCalledWith('prompt', expect.objectContaining({ timeout: 60000 }));
  });

  it('defaults to 120000 when no timeout is given', async () => {
    const { error } = await parse([]);
    expect(error).toBeUndefined();
    expect(runClaude).toHaveBeenCalledWith('prompt', expect.objectContaining({ timeout: 120000 }));
  });
});
