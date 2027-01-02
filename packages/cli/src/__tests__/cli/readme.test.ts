import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { createCli } from '../../cli/index.js';

const README = readFileSync(
  resolve(fileURLToPath(import.meta.url), '../../../../../../README.md'),
  'utf8'
);

interface Documented {
  name: string;
  longOptions: string[];
}

function collect(cmd: Command, prefix: string[], out: Documented[]): void {
  for (const sub of cmd.commands) {
    // Commander has no public flag for hidden commands.
    if ((sub as unknown as { _hidden?: boolean })._hidden) continue;
    const path = [...prefix, sub.name()];
    out.push({
      name: path.join(' '),
      longOptions: sub.options.map((o) => o.long).filter((l): l is string => !!l),
    });
    collect(sub, path, out);
  }
}

const commands: Documented[] = [];
collect(createCli(), [], commands);

describe('README covers the CLI', () => {
  it('finds the commands to check', () => {
    const names = commands.map((c) => c.name);
    expect(names).toContain('feature-verify');
    expect(names).not.toContain('agent hook');
  });

  it.each(commands.map((c) => [c.name, c] as const))('documents `%s`', (name, cmd) => {
    expect(README.includes(`qualyx ${name}`), `command ${name}`).toBe(true);
    for (const opt of cmd.longOptions) {
      expect(README.includes(opt), `${name} ${opt}`).toBe(true);
    }
  });
});
