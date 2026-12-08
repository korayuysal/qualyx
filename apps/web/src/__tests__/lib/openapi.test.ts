import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { schema } from '@qualyx/core';

// The published API docs (docs/openapi.yaml, served at docs.qualyx.dev) must describe the routes that exist.
const ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));
const API_DIR = join(ROOT, 'apps/web/src/app/api/v1');
const spec = parse(readFileSync(join(ROOT, 'docs/openapi.yaml'), 'utf-8'));

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return routeFiles(path);
    return entry.name === 'route.ts' ? [path] : [];
  });
}

/** "qa/runs/[id]/route.ts" -> "/api/v1/qa/runs/{}" so parameter names do not matter. */
function routeKey(file: string): string {
  const segments = relative(API_DIR, file).split(sep).slice(0, -1);
  return `/api/v1/${segments.map((s) => (s.startsWith('[') ? '{}' : s)).join('/')}`;
}

const specKey = (path: string) => path.replace(/\{[^}]+\}/g, '{}');

describe('docs/openapi.yaml', () => {
  it('documents every v1 route and method, and nothing else', () => {
    const fromCode = routeFiles(API_DIR).flatMap((file) => {
      const source = readFileSync(file, 'utf-8');
      return METHODS.filter((m) => new RegExp(`export async function ${m}\\b`).test(source)).map(
        (m) => `${m} ${routeKey(file)}`,
      );
    });
    const fromSpec = Object.entries(spec.paths as Record<string, Record<string, unknown>>).flatMap(([path, ops]) =>
      Object.keys(ops)
        .filter((k) => METHODS.includes(k.toUpperCase()))
        .map((m) => `${m.toUpperCase()} ${specKey(path)}`),
    );

    expect(fromCode.length).toBeGreaterThan(0);
    expect(fromSpec.sort()).toEqual(fromCode.sort());
  });

  it('lists the run statuses the database stores', () => {
    expect(spec.components.schemas.RunStatus.enum).toEqual(schema.runs.status.enumValues);
    expect(spec.components.schemas.Finding.properties.status.enum).toEqual(schema.testResults.status.enumValues);
  });

  it('resolves every $ref', () => {
    const refs = JSON.stringify(spec).match(/"\$ref":"[^"]+"/g) ?? [];
    for (const ref of refs) {
      const path = ref.slice(8, -1).replace(/^#\//, '').split('/');
      const target = path.reduce<unknown>((node, key) => (node as Record<string, unknown>)?.[key], spec);
      expect(target, ref).toBeDefined();
    }
  });
});
