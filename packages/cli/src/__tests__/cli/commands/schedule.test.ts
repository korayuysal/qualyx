import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';
import { parseConfigFromYaml } from '@qualyx/core';
import { renderGithubWorkflow, renderCrontab, shellQuote } from '../../../cli/commands/schedule.js';

function app(name: string, rules: Array<{ id: string; schedule: string }>): string {
  const ruleYaml = rules
    .map(
      (r) => `      - id: ${JSON.stringify(r.id)}
        name: Rule ${JSON.stringify(r.id)}
        severity: high
        schedule: '${r.schedule}'
        steps:
          - Open the page
        validations:
          - Page loads`
    )
    .join('\n');
  return `  - name: ${name}
    url: https://example.com
    rules:
${ruleYaml}`;
}

function makeConfig(extra: Array<{ id: string; schedule: string }> = []) {
  const yaml = `organization:
  name: Test
apps:
${app('shop', [
  { id: 'login', schedule: '0 7 * * *' },
  { id: 'checkout', schedule: '0 9 * * 1' },
  ...extra,
])}
${app('admin', [{ id: 'login', schedule: '0 7 * * *' }])}
`;
  return parseConfigFromYaml(yaml, {}).config;
}

type Workflow = {
  on: { schedule: Array<{ cron: string }> };
  jobs: { test: { steps: Array<{ name: string; run?: string }> } };
};

function stepScript(output: string, name: string): string {
  const wf = YAML.parse(output) as Workflow;
  const step = wf.jobs.test.steps.find((s) => s.name === name);
  if (!step?.run) throw new Error(`step not found: ${name}`);
  return step.run;
}

describe('schedule github', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'qualyx-schedule-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function runScript(script: string, env: Record<string, string>) {
    const file = join(dir, 'script.sh');
    writeFileSync(file, script);
    return spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', file], {
      cwd: dir,
      encoding: 'utf-8',
      env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, ...env },
    });
  }

  function stubQualyx(failForApp?: string) {
    const bin = join(dir, 'bin');
    const stub = join(bin, 'qualyx');
    const body = `#!/bin/bash
echo "$*" >> "${join(dir, 'calls.log')}"
${failForApp ? `case "$*" in *"--app ${failForApp} "*) exit 1;; esac` : ''}
exit 0
`;
    spawnSync('mkdir', ['-p', bin]);
    writeFileSync(stub, body);
    chmodSync(stub, 0o755);
  }

  it('renders valid YAML with one cron per schedule', () => {
    const out = renderGithubWorkflow(makeConfig());
    const wf = YAML.parse(out) as Workflow;
    expect(wf.on.schedule.map((s) => s.cron)).toEqual(['0 7 * * *', '0 9 * * 1']);
  });

  it('keeps GitHub expressions intact and HTML escapes out', () => {
    const out = renderGithubWorkflow(makeConfig());
    expect(out).toContain('${{ github.event.schedule }}');
    expect(out).toContain('${{ steps.determine-rule.outputs.rule }}');
    expect(out).toContain('${{ steps.determine-rule.outputs.app }}');
    expect(out).toContain('${{ steps.determine-rule.outputs.targets }}');
    expect(out).not.toContain('${\\{');
    expect(out).not.toContain('&#x27;');
    expect(out).not.toContain('&amp;');
  });

  it('never puts a GitHub expression inside a run script', () => {
    const out = renderGithubWorkflow(makeConfig());
    for (const name of ['Determine which rule to run', 'Run Qualyx tests']) {
      expect(stepScript(out, name)).not.toContain('${{');
    }
  });

  it('sends --app with every --rule', () => {
    const out = renderGithubWorkflow(makeConfig());
    const lines = out.split('\n').filter((l) => l.includes('--rule'));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toContain('--app');
  });

  it('fails the loop when one target fails but still runs the others', () => {
    const script = stepScript(renderGithubWorkflow(makeConfig()), 'Run Qualyx tests');
    stubQualyx('admin');
    const res = runScript(script, { TARGETS: 'shop\tlogin\nadmin\tlogin' });
    expect(res.status).not.toBe(0);
    const calls = readFileSync(join(dir, 'calls.log'), 'utf-8');
    expect(calls).toContain('--app shop --rule login');
    expect(calls).toContain('--app admin --rule login');
  });

  it('passes when every target passes', () => {
    const script = stepScript(renderGithubWorkflow(makeConfig()), 'Run Qualyx tests');
    stubQualyx();
    const res = runScript(script, { TARGETS: 'shop\tlogin\nadmin\tlogin' });
    expect(res.status).toBe(0);
  });

  it('runs a single app and rule together', () => {
    const script = stepScript(renderGithubWorkflow(makeConfig()), 'Run Qualyx tests');
    stubQualyx();
    const res = runScript(script, { APP: 'shop', RULE: 'checkout' });
    expect(res.status).toBe(0);
    expect(readFileSync(join(dir, 'calls.log'), 'utf-8')).toContain('--app shop --rule checkout');
  });

  it('writes all targets for a shared schedule', () => {
    const script = stepScript(renderGithubWorkflow(makeConfig()), 'Determine which rule to run');
    const outFile = join(dir, 'out.txt');
    const res = runScript(script, { CURRENT_CRON: '0 7 * * *', GITHUB_OUTPUT: outFile });
    expect(res.status).toBe(0);
    const out = readFileSync(outFile, 'utf-8');
    expect(out).toContain('shop\tlogin');
    expect(out).toContain('admin\tlogin');
  });

  it('writes app and rule for a single-rule schedule', () => {
    const script = stepScript(renderGithubWorkflow(makeConfig()), 'Determine which rule to run');
    const outFile = join(dir, 'out.txt');
    const res = runScript(script, { CURRENT_CRON: '0 9 * * 1', GITHUB_OUTPUT: outFile });
    expect(res.status).toBe(0);
    const out = readFileSync(outFile, 'utf-8');
    expect(out).toContain('app=shop\n');
    expect(out).toContain('rule=checkout\n');
  });

  it('passes manual dispatch inputs as data, not code', () => {
    const script = stepScript(renderGithubWorkflow(makeConfig()), 'Determine which rule to run');
    const outFile = join(dir, 'out.txt');
    const evil = '"; touch pwned; "';
    const res = runScript(script, { INPUT_RULE: evil, INPUT_APP: 'shop', GITHUB_OUTPUT: outFile });
    expect(res.status).toBe(0);
    expect(readFileSync(outFile, 'utf-8')).toContain(`rule=${evil}\n`);
    expect(existsSync(join(dir, 'pwned'))).toBe(false);
  });

  it('handles a rule ID with quotes safely', () => {
    const evilId = "x'; touch pwned; '";
    const out = renderGithubWorkflow(makeConfig([{ id: evilId, schedule: '0 5 * * *' }]));
    const script = stepScript(out, 'Determine which rule to run');
    const outFile = join(dir, 'out.txt');
    const res = runScript(script, { CURRENT_CRON: '0 5 * * *', GITHUB_OUTPUT: outFile });
    expect(res.status).toBe(0);
    expect(readFileSync(outFile, 'utf-8')).toContain(`rule=${evilId}\n`);
    expect(existsSync(join(dir, 'pwned'))).toBe(false);
  });
});

describe('schedule cron', () => {
  it('sends --app with --rule and uses separate log files', () => {
    const out = renderCrontab(makeConfig(), '/srv/my project', new Date(0));
    const entries = out.split('\n').filter((l) => l.includes('qualyx run'));
    expect(entries).toHaveLength(3);
    expect(out).toContain("--app 'shop' --rule 'login'");
    expect(out).toContain("--app 'admin' --rule 'login'");
    expect(out).toContain('/tmp/qualyx-shop-login.log');
    expect(out).toContain('/tmp/qualyx-admin-login.log');
    expect(out).toContain("cd '/srv/my project'");
  });

  it('keeps quotes and slashes out of the log path', () => {
    const out = renderCrontab(makeConfig([{ id: "a b/c'd", schedule: '0 5 * * *' }]), '/srv', new Date(0));
    expect(out).toContain('/tmp/qualyx-shop-a_b_c_d.log');
    expect(out).toContain("--rule 'a b/c'\\''d'");
  });
});

describe('shellQuote', () => {
  it('wraps in single quotes and escapes embedded ones', () => {
    expect(shellQuote("a'b")).toBe("'a'\\''b'");
  });
});
