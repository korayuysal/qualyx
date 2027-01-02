import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  preview: vi.fn(),
  printDryRun: vi.fn(),
}));

const CONFIG = {
  organization: { name: 'Test' },
  apps: [
    { name: 'shop', rules: [], environments: { staging: 'https://s', production: 'https://p' } },
    { name: 'admin', rules: [] },
  ],
};

vi.mock('@qualyx/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qualyx/core')>();
  return {
    ...actual,
    loadConfig: vi.fn(() => ({ config: CONFIG, warnings: [] })),
    Executor: class {
      run = mocks.run;
      getExecutionPreview = mocks.preview;
    },
    printDryRunPreview: mocks.printDryRun,
    saveRunResult: vi.fn(),
    sendAllNotifications: vi.fn().mockResolvedValue([]),
  };
});

import { runRun, checkEnvironment } from '../../../cli/commands/run.js';

describe('runRun --environment', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  const output = () => logSpy.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n');

  beforeEach(() => {
    Object.values(mocks).forEach((m) => m.mockReset());
    mocks.run.mockResolvedValue({ failed: 0, results: [] });
    mocks.preview.mockReturnValue([{ app: 'shop' }, { app: 'admin' }]);
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    exitSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('exits 1 for an unknown environment and lists the choices', async () => {
    await runRun({ environment: 'nosuchenv', save: false });
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(output()).toContain('Unknown environment "nosuchenv"');
    expect(output()).toContain('shop: staging, production');
    expect(output()).toContain('admin: (none, uses url)');
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('exits 1 in dry-run mode without printing the preview', async () => {
    await runRun({ environment: 'nosuchenv', dryRun: true });
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mocks.printDryRun).not.toHaveBeenCalled();
  });

  it('runs when the selected app has the environment', async () => {
    mocks.preview.mockReturnValue([{ app: 'shop' }]);
    await runRun({ environment: 'staging', app: 'shop', save: false });
    expect(exitSpy).not.toHaveBeenCalled();
    expect(mocks.run).toHaveBeenCalledTimes(1);
  });

  it('warns but runs when only some apps have the environment', async () => {
    await runRun({ environment: 'staging', save: false });
    expect(exitSpy).not.toHaveBeenCalled();
    expect(output()).toContain('admin have no environment "staging"');
    expect(mocks.run).toHaveBeenCalledTimes(1);
  });

  it('exits 1 when the selected app is not the one with the environment', async () => {
    mocks.preview.mockReturnValue([{ app: 'admin' }]);
    await runRun({ environment: 'staging', app: 'admin', save: false });
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('prints nothing extra without --environment', async () => {
    await runRun({ save: false });
    expect(exitSpy).not.toHaveBeenCalled();
    expect(output()).not.toContain('environment');
  });

  it('does not treat inherited property names as environments', async () => {
    await runRun({ environment: 'constructor', save: false });
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(checkEnvironment(CONFIG.apps as never, '__proto__').matched).toEqual([]);
  });
});
