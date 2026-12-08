import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { parse } from 'yaml';

// docs/ is served by the `docs` container (deploy/Dockerfile.docs) at docs.qualyx.dev.
const ROOT = path.resolve(__dirname, '../../../../..');
const DOCS = path.join(ROOT, 'docs');

function htmlFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return htmlFiles(full);
    return e.name.endsWith('.html') ? [full] : [];
  });
}

describe('docs site', () => {
  it('runs as a static container that can reach nothing but the shared proxy network', () => {
    const docs = parse(fs.readFileSync(path.join(ROOT, 'deploy/docker-compose.yml'), 'utf8')).services.docs;
    expect(docs.networks).toEqual({ infra: { aliases: ['qualyx-docs'] } });
    expect(docs.read_only).toBe(true);
    expect(docs.cap_drop).toEqual(['ALL']);
    expect(docs.user).not.toMatch(/^0(:|$)/);
    expect(docs.env_file).toBeUndefined();
    expect(docs.environment).toBeUndefined();

    const caddyfile = fs.readFileSync(path.join(ROOT, 'deploy/docs.Caddyfile'), 'utf8');
    expect(caddyfile).toMatch(/^\s*admin off$/m);
    expect(caddyfile).toMatch(/^:8080 \{/m);
  });

  it('has no broken links between its pages', () => {
    const broken: string[] = [];
    for (const file of htmlFiles(DOCS)) {
      const html = fs.readFileSync(file, 'utf8');
      for (const [, url] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
        if (/^(https?:|mailto:|#|data:)/.test(url)) continue;
        const target = path.resolve(path.dirname(file), url.replace(/[?#].*$/, ''));
        const resolved = url.endsWith('/') || fs.existsSync(target) && fs.statSync(target).isDirectory()
          ? path.join(target, 'index.html')
          : target;
        if (!resolved.startsWith(DOCS) || !fs.existsSync(resolved)) broken.push(`${path.relative(DOCS, file)} -> ${url}`);
      }
    }
    expect(broken).toEqual([]);
    expect(htmlFiles(DOCS).length).toBeGreaterThanOrEqual(10);
  });
});
