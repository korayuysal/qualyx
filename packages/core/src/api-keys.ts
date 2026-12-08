import crypto from 'node:crypto';
import { deriveApiKeyHmacKey } from './crypto.js';

/** Every workspace API key starts with this, so leaked keys are easy to find (secret scanners, logs). */
export const API_KEY_PREFIX = 'qx_';
const PREFIX_SHOWN = API_KEY_PREFIX.length + 8;

export interface NewApiKey {
  /** Shown to the user once, never stored. */
  key: string;
  /** Stored and shown in lists, to tell keys apart. */
  prefix: string;
  hash: string;
}

/**
 * HMAC-SHA-512 with a server-side key: a copy of the database alone cannot be used to check guessed keys, and
 * SHA-512 keeps a 256-bit margin even against quantum search.
 */
export function hashApiKey(key: string, secret?: string): string {
  return crypto.createHmac('sha512', deriveApiKeyHmacKey(secret)).update(key).digest('hex');
}

export function generateApiKey(): NewApiKey {
  const key = API_KEY_PREFIX + crypto.randomBytes(32).toString('base64url');
  return { key, prefix: key.slice(0, PREFIX_SHOWN), hash: hashApiKey(key) };
}

export function looksLikeApiKey(value: string): boolean {
  return /^qx_[A-Za-z0-9_-]{43}$/.test(value);
}
