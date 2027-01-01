import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { parse } from 'yaml';

// web and worker run as uid 1001 and share the screenshots volume. Docker gives a new volume the owner of the
// image's folder, so each image must create it owned by 1001; a root-owned volume fails every run (EACCES).
const DEPLOY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../deploy');
const compose = parse(fs.readFileSync(path.join(DEPLOY, 'docker-compose.yml'), 'utf8'));

const usersOfVolume = Object.entries(compose.services as Record<string, { volumes?: unknown[]; build?: { dockerfile: string } }>)
  .map(([name, s]) => [name, { build: s.build, volumes: (s.volumes ?? []).filter((v) => typeof v === 'string') }] as const)
  .filter(([, s]) => s.volumes.some((v) => v.startsWith('qualyx_screenshots:')));

describe('the shared screenshots volume', () => {
  it('is mounted by web and worker', () => {
    expect(usersOfVolume.map(([name]) => name).sort()).toEqual(['web', 'worker']);
  });

  it.each(usersOfVolume)('%s: its image creates the folder owned by its uid 1001 user', (_name, service) => {
    const dockerfile = fs.readFileSync(path.join(DEPLOY, '..', service.build!.dockerfile), 'utf8');
    const mountPath = service.volumes.find((v) => v.startsWith('qualyx_screenshots:'))!.split(':')[1];

    expect(dockerfile).toContain(`mkdir -p ${mountPath} && chown 1001:1001 ${mountPath}`);
    const user = dockerfile.match(/^USER (\S+)/m)?.[1];
    expect(user === 'pwuser' || dockerfile.includes(`--uid 1001`)).toBe(true);
    // The folder must exist before USER drops root, or chown would fail at build time.
    expect(dockerfile.indexOf('chown 1001:1001')).toBeLessThan(dockerfile.search(/^USER /m));
  });
});
