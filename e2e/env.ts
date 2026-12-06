import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const WEB_PORT = 3100;
export const BASE_URL = `http://localhost:${WEB_PORT}`;

export const ADMIN = { email: 'admin@e2e.test', password: 'e2e-admin-password', name: 'E2E Admin' };
export const MEMBER = { email: 'member@e2e.test', password: 'e2e-member-password', name: 'E2E Member' };

/** Environment for the web app and the worker: the throwaway compose.e2e.yml database, local URLs only. */
export const appEnv: Record<string, string> = {
  DATABASE_URL: process.env.E2E_DATABASE_URL ?? 'postgres://qualyx:qualyx@127.0.0.1:55432/qualyx_e2e_test',
  AUTH_SECRET: 'e2e-auth-secret-not-for-production-0123456789',
  AUTH_URL: BASE_URL,
  AUTH_TRUST_HOST: 'true',
  APP_URL: BASE_URL,
  QUALYX_ENCRYPTION_KEY: 'e2e-encryption-key-not-for-production',
  QUALYX_SCREENSHOTS_DIR: path.join(os.tmpdir(), 'qualyx-e2e-screenshots'),
  NEXT_TELEMETRY_DISABLED: '1',
};
