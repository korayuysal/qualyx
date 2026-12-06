import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, OIDC_ISSUER } from './oidc-provider';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const WEB_PORT = 3100;
export const BASE_URL = `http://localhost:${WEB_PORT}`;

export const ADMIN = { email: 'admin@e2e.test', password: 'e2e-admin-password', name: 'E2E Admin' };
export const MEMBER = { email: 'member@e2e.test', password: 'e2e-member-password', name: 'E2E Member' };
/** Created by migration 0005. */
export const DEFAULT_WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';

/** The owner: migrations and seeding. The app itself signs in as qualyx_app, like in production. */
export const OWNER_DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgres://qualyx:qualyx@127.0.0.1:55432/qualyx_e2e_test';
export const APP_DB_PASSWORD = 'e2e-app-db-password-not-for-production';
const DATABASE_URL = (() => {
  const url = new URL(OWNER_DATABASE_URL);
  url.username = 'qualyx_app';
  url.password = APP_DB_PASSWORD;
  return url.toString();
})();

/**
 * Environment for the web app and the worker: the throwaway compose.e2e.yml database, local URLs only. Every
 * database variable is set, because process env wins over any apps/web/.env file pointing somewhere real.
 */
export const appEnv: Record<string, string> = {
  DATABASE_URL,
  DATABASE_URL_DIRECT: DATABASE_URL,
  DATABASE_SSL: 'false',
  AUTH_SECRET: 'e2e-auth-secret-not-for-production-0123456789',
  AUTH_URL: BASE_URL,
  AUTH_TRUST_HOST: 'true',
  APP_URL: BASE_URL,
  QUALYX_ENCRYPTION_KEY: 'e2e-encryption-key-not-for-production',
  QUALYX_SCREENSHOTS_DIR: path.join(os.tmpdir(), 'qualyx-e2e-screenshots'),
  NEXT_TELEMETRY_DISABLED: '1',
  // SSO against the stand-in provider in e2e/oidc-provider.ts.
  OIDC_ISSUER,
  OIDC_CLIENT_ID,
  OIDC_CLIENT_SECRET,
  OIDC_DISPLAY_NAME: 'Test SSO',
  OIDC_ALLOWED_DOMAINS: 'e2e.test',
};
