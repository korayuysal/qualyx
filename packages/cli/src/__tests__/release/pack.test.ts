import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

// What `npm publish` would ship for the two public packages: qualyx (the CLI) and @qualyx/core, which it needs.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

type Manifest = {
  name: string;
  version: string;
  private?: boolean;
  bin?: Record<string, string>;
  dependencies?: Record<string, string>;
  publishConfig?: { access?: string };
};
const manifest = (dir: string): Manifest =>
  JSON.parse(fs.readFileSync(path.join(ROOT, dir, 'package.json'), 'utf8'));

const WORKSPACES = ['packages/core', 'packages/cli', 'packages/worker', 'apps/web'].map((dir) => ({
  dir,
  ...manifest(dir),
}));

/** `npm pack --dry-run`: the files the tarball would hold. */
function packedFiles(dir: string, scripts: boolean): string[] {
  const args = ['pack', '--dry-run', '--json', '-w', dir, ...(scripts ? [] : ['--ignore-scripts'])];
  const out = execFileSync('npm', args, {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, npm_config_offline: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return (JSON.parse(out) as Array<{ files: Array<{ path: string }> }>)[0].files.map((f) => f.path);
}

/** Every file under a package's templates/ (other branches add subfolders such as templates/agent-skill/). */
function templateFiles(dir: string): string[] {
  const base = path.join(ROOT, dir);
  return (fs.readdirSync(path.join(base, 'templates'), { recursive: true }) as string[])
    .map((f) => path.join('templates', f).split(path.sep).join('/'))
    .filter((f) => fs.statSync(path.join(base, f)).isFile());
}

const files: Record<string, string[]> = {};

beforeAll(() => {
  // The CLI's prepack builds it and copies in the README and LICENSE. Core is packed from its existing build
  // (built before the tests run), so other test files importing it are not disturbed by a rebuild.
  files['packages/cli'] = packedFiles('packages/cli', true);
  files['packages/core'] = packedFiles('packages/core', false);
}, 180_000);

describe.each(['packages/cli', 'packages/core'])('%s tarball', (dir) => {
  const pkg = WORKSPACES.find((w) => w.dir === dir)!;

  it('is public', () => {
    expect(pkg.private).toBeFalsy();
    expect(pkg.publishConfig?.access).toBe('public');
  });

  it('holds the build and every template, and no tests', () => {
    expect(files[dir]).toContain('package.json');
    expect(files[dir]).toContain('dist/index.js');
    expect(files[dir]).toContain('dist/index.d.ts');
    expect(files[dir]).toEqual(expect.arrayContaining(templateFiles(dir)));
    expect(files[dir].filter((f) => f.includes('__tests__'))).toEqual([]);
    expect(files[dir].filter((f) => !/^(dist\/|templates\/|package\.json$|README\.md$|LICENSE$)/.test(f))).toEqual([]);
  });

  it('depends only on published packages, with real version ranges', () => {
    for (const [name, range] of Object.entries(pkg.dependencies ?? {})) {
      expect(range, name).not.toMatch(/^(\*|latest|workspace:|file:|link:)/);
      const workspace = WORKSPACES.find((w) => w.name === name);
      if (workspace) {
        expect(workspace.private, `${name} is private`).toBeFalsy();
        expect([workspace.version, `^${workspace.version}`], `${name} range`).toContain(range);
      }
    }
  });
});

describe('packages/cli tarball', () => {
  it('ships the qualyx binary, README and LICENSE', () => {
    const bin = manifest('packages/cli').bin?.qualyx;
    expect(bin).toBe('dist/index.js');
    expect(files['packages/cli']).toEqual(expect.arrayContaining(['dist/index.js', 'README.md', 'LICENSE']));
  });
});
