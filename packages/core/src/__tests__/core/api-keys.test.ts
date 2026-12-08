import crypto from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { generateApiKey, hashApiKey, looksLikeApiKey } from '../../api-keys.js';

describe('api keys', () => {
  it('makes random qx_ keys whose stored parts do not reveal the key', () => {
    const a = generateApiKey();
    const b = generateApiKey();

    expect(a.key).not.toBe(b.key);
    expect(looksLikeApiKey(a.key)).toBe(true);
    expect(a.prefix).toBe(a.key.slice(0, 11));
    expect(a.hash).toBe(hashApiKey(a.key));
    expect(a.hash).toMatch(/^[0-9a-f]{128}$/);
    expect(a.hash).not.toContain(a.key.slice(3));
  });

  it('hashes with HMAC-SHA-512 keyed by the server secret, so the database alone cannot check a key', () => {
    const { key } = generateApiKey();
    const plainSha = crypto.createHash('sha512').update(key).digest('hex');

    expect(hashApiKey(key, 'secret-one')).toBe(hashApiKey(key, 'secret-one'));
    expect(hashApiKey(key, 'secret-one')).not.toBe(hashApiKey(key, 'secret-two'));
    expect(hashApiKey(key, 'secret-one')).not.toBe(plainSha);
    expect(hashApiKey(key, 'secret-one')).toHaveLength(128);
  });

  it('recognises only well-formed keys', () => {
    expect(looksLikeApiKey('qx_short')).toBe(false);
    expect(looksLikeApiKey(`xx_${'a'.repeat(43)}`)).toBe(false);
    expect(looksLikeApiKey(`qx_${'a'.repeat(43)} `)).toBe(false);
    expect(looksLikeApiKey(`qx_${'a'.repeat(43)}`)).toBe(true);
  });
});
