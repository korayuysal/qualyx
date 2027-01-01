import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ScheduledRule } from '@qualyx/core';
import { renderCrontab } from '../../../cli/commands/schedule.js';

const ID = "smoke test 'a'";
const LOGS = ['/tmp/qualyx-shop-smoke_test__a_.log', '/tmp/qualyx-admin-smoke_test__a_.log'];

function rule(over: Partial<ScheduledRule> = {}): ScheduledRule {
  return {
    appName: 'shop',
    ruleId: ID,
    ruleName: 'Smoke',
    schedule: '0 7 * * *',
    severity: 'high',
    ...over,
  };
}

/** Command part of each non-comment line, as cron hands it to sh. */
function commands(output: string): string[] {
  return output
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('#'))
    .map((l) => l.split(/\s+/).slice(5).join(' ').replace(/\\%/g, '%'));
}

function rawLines(output: string): string[] {
  return output.split('\n').filter((l) => l.trim() && !l.startsWith('#'));
}

describe('renderCrontab', () => {
  let root: string;
  let projectPath: string;
  let bin: string;
  let argvFile: string;
  let cwdFile: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'qualyx-cron-'));
    projectPath = join(root, "it's R&D 100%");
    mkdirSync(projectPath, { recursive: true });
    bin = join(root, 'bin');
    mkdirSync(bin);
    argvFile = join(root, 'argv.txt');
    cwdFile = join(root, 'cwd.txt');
    const stub = join(bin, 'qualyx');
    writeFileSync(
      stub,
      `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvFile}'\npwd > '${cwdFile}'\n`
    );
    chmodSync(stub, 0o755);
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
    for (const f of LOGS) rmSync(f, { force: true });
  });

  const render = (rules: ScheduledRule[]) =>
    renderCrontab(rules, projectPath, '2025-01-01T00:00:00.000Z');

  function runCommand(cmd: string): void {
    execFileSync('sh', ['-c', cmd], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
  }

  it('has no HTML escapes', () => {
    const out = render([rule(), rule({ appName: 'admin' })]);
    expect(out).not.toMatch(/&#x27;|&amp;|&#x3D;/);
  });

  it('escapes % and produces valid shell', () => {
    const out = render([rule(), rule({ appName: 'admin' })]);
    for (const line of rawLines(out)) {
      const cmd = line.split(/\s+/).slice(5).join(' ');
      expect(cmd).not.toMatch(/(^|[^\\])%/);
    }
    for (const cmd of commands(out)) {
      expect(() => execFileSync('sh', ['-n', '-c', cmd])).not.toThrow();
    }
  });

  it('runs only its own app and rule', () => {
    const out = render([rule(), rule({ appName: 'admin' })]);
    const [shop, admin] = commands(out);

    runCommand(shop);
    expect(readFileSync(argvFile, 'utf-8').split('\n').slice(0, -1)).toEqual([
      'run', '--app', 'shop', '--rule', ID, '--report',
    ]);
    expect(readFileSync(cwdFile, 'utf-8').trim().endsWith("it's R&D 100%")).toBe(true);
    expect(existsSync(LOGS[0])).toBe(true);

    runCommand(admin);
    expect(readFileSync(argvFile, 'utf-8')).toContain('admin');
    expect(existsSync(LOGS[1])).toBe(true);
  });

  it('does not run shell code from a rule ID', () => {
    const marker = join(root, 'pwned');
    const out = render([rule({ ruleId: `a\`touch ${marker}\`` })]);
    runCommand(commands(out)[0]);
    expect(existsSync(marker)).toBe(false);
    rmSync(`/tmp/qualyx-shop-${`a\`touch ${marker}\``.replace(/[^A-Za-z0-9._-]/g, '_')}.log`, {
      force: true,
    });
  });

  it('keeps a newline in a rule name on one comment line', () => {
    const out = render([rule({ ruleName: 'x\n* * * * * evil' })]);
    expect(rawLines(out)).toHaveLength(1);
  });

  it('rejects bad schedules and accepts @daily', () => {
    expect(() => render([rule({ schedule: '0 7 * * * extra' })])).toThrow(/invalid schedule/);
    expect(() => render([rule({ schedule: '0 7 * *\n* * * * * x' })])).toThrow(/invalid schedule/);
    expect(() => render([rule({ schedule: '@daily' })])).not.toThrow();
  });

  // Follows do_command.c: a backslash hides the next character, and only "\\%" loses its backslash.
  function asCron(line: string): string {
    const cmd = line.split(/\s+/).slice(5).join(' ');
    let out = '';
    for (let i = 0; i < cmd.length; i++) {
      if (cmd[i] === '\\' && i + 1 < cmd.length) {
        i++;
        out += cmd[i] === '%' ? '%' : '\\' + cmd[i];
      } else if (cmd[i] === '%') {
        return out;
      } else out += cmd[i];
    }
    return out;
  }

  it('keeps a backslash before a percent sign', () => {
    const id = 'a\\%b';
    const out = render([rule({ ruleId: id })]);
    runCommand(asCron(rawLines(out)[0]));
    expect(readFileSync(argvFile, 'utf-8')).toContain(`--rule\n${id}\n`);
    rmSync('/tmp/qualyx-shop-a__b.log', { force: true });
  });
});
