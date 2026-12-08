import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyBugs } from './bugs.js';

export const APP_DIR = fileURLToPath(new URL('../app/', import.meta.url));

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};

export interface DemoServer {
  /** Base URL of the clean app, ending in a slash. */
  url: string;
  /**
   * Registers a variant of the app with these bugs and returns its base URL. The path holds a random token, not
   * the bug ids, so the agent under test cannot read the bug from the URL.
   */
  variantUrl(bugIds: readonly string[]): string;
  close(): Promise<void>;
}

export interface DemoServerOptions {
  port?: number;
  host?: string;
}

function loadAppFiles(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files.set(relative(dir, path).split(sep).join('/'), readFileSync(path, 'utf-8'));
  }
  return files;
}

function contentType(path: string): string {
  return CONTENT_TYPES[path.slice(path.lastIndexOf('.'))] ?? 'application/octet-stream';
}

/** Serves the demo shop. Files are served from memory, so request paths never touch the file system. */
export async function startDemoServer(options: DemoServerOptions = {}): Promise<DemoServer> {
  const host = options.host ?? '127.0.0.1';
  const clean = loadAppFiles(APP_DIR);
  const variants = new Map<string, Map<string, string>>();

  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    let files: Map<string, string> | undefined = clean;
    let path = pathname.slice(1);

    const variant = /^\/v\/([0-9a-f]+)\/(.*)$/.exec(pathname);
    if (variant) {
      files = variants.get(variant[1]);
      path = variant[2];
    }
    if (path === '') path = 'index.html';

    const body = req.method === 'GET' || req.method === 'HEAD' ? files?.get(path) : undefined;
    if (body === undefined) {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end('<!DOCTYPE html><title>Page not found</title><h1>404: Page not found</h1>');
      return;
    }
    res.writeHead(200, { 'content-type': contentType(path), 'cache-control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : body);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Demo server has no TCP address');
  const origin = `http://${host.includes(':') ? `[${host}]` : host}:${address.port}`;

  return {
    url: `${origin}/`,
    variantUrl(bugIds) {
      const token = randomBytes(6).toString('hex');
      variants.set(token, applyBugs(clean, bugIds));
      return `${origin}/v/${token}/`;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
