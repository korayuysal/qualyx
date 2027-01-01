import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CommanderError } from 'commander';

vi.mock('../../../cli/commands/run.js', () => ({ runRun: vi.fn() }));

import { createCli } from '../../../cli/index.js';
import { runRun } from '../../../cli/commands/run.js';

async function parse(args: string[]): Promise<{ err: string; error?: unknown }> {
  const program = createCli();
  const run = program.commands.find((c) => c.name() === 'run')!;
  let err = '';
  run.exitOverride().configureOutput({
    writeErr: (s) => {
      err += s;
    },
    writeOut: () => {},
  });
  try {
    await program.parseAsync(['node', 'qualyx', 'run', ...args]);
    return { err };
  } catch (error) {
    return { err, error };
  }
}

describe('qualyx run numeric options', () => {
  beforeEach(() => {
    vi.mocked(runRun).mockReset();
  });

  const cases: Array<[string, string[]]> = [
    ['--max-parallel', ['abc', '-1', '1.5', '0', '12abc', '1e3']],
    ['--timeout', ['abc', '-1', '1.5', '0']],
    ['--retries', ['abc', '-1', '1.5']],
  ];

  for (const [flag, values] of cases) {
    it.each(values)(`rejects ${flag}=%s`, async (value) => {
      const { err, error } = await parse([`${flag}=${value}`]);
      expect(error).toBeInstanceOf(CommanderError);
      expect((error as CommanderError).exitCode).toBe(1);
      expect(err).toContain(flag);
      expect(runRun).not.toHaveBeenCalled();
    });
  }

  it.each([
    [['--retries', '0'], { retries: 0 }],
    [['--retries', '3'], { retries: 3 }],
    [['--timeout', '60000'], { timeout: 60000 }],
    [['--parallel', '--max-parallel', '4'], { maxParallel: 4 }],
  ])('accepts %j', async (args, expected) => {
    const { error } = await parse(args);
    expect(error).toBeUndefined();
    expect(runRun).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runRun).mock.calls[0]).toEqual(
      expect.arrayContaining([expect.objectContaining(expected)]),
    );
  });
});
