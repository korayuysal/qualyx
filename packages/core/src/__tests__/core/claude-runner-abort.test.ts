import { describe, it, expect, vi } from 'vitest';

const spawn = vi.fn();
vi.mock('node:child_process', () => ({ spawn }));

const { runClaude } = await import('../../claude-runner.js');

describe('runClaude with an abort signal', () => {
  it('does not start Claude when the signal is already aborted', async () => {
    const abort = new AbortController();
    abort.abort();

    await expect(runClaude('prompt', { signal: abort.signal })).rejects.toThrow();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('kills the Claude process when the signal is aborted', async () => {
    const { EventEmitter } = await import('node:events');
    const child = Object.assign(new EventEmitter(), {
      stdin: { write: vi.fn(), end: vi.fn() },
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });
    spawn.mockReturnValueOnce(child);
    const abort = new AbortController();

    const result = runClaude('prompt', { signal: abort.signal, timeout: 60_000 });
    abort.abort();

    await expect(result).rejects.toThrow('aborted');
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });
});
