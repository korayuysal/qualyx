import crypto from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const V1_PREFIX = 'v1';
const V2_PREFIX = 'v2';

let warnedFallback = false;

function getRawSecretMaterial(explicitSecret?: string): string {
  if (explicitSecret) return explicitSecret;
  if (process.env.QUALYX_ENCRYPTION_KEY) return process.env.QUALYX_ENCRYPTION_KEY;
  if (process.env.AUTH_SECRET) {
    if (!warnedFallback && process.env.NODE_ENV === 'production') {
      warnedFallback = true;
      console.warn(
        '[qualyx:crypto] QUALYX_ENCRYPTION_KEY is not set; deriving integration key from AUTH_SECRET. Set a dedicated QUALYX_ENCRYPTION_KEY for key isolation.',
      );
    }
    return process.env.AUTH_SECRET;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('QUALYX_ENCRYPTION_KEY (or AUTH_SECRET) must be set in production');
  }
  return 'qualyx-dev-encryption-key-change-in-prod';
}

function deriveV1Key(secret?: string): Buffer {
  return crypto.createHash('sha256').update(getRawSecretMaterial(secret)).digest();
}

/**
 * Key for HMAC-SHA-512 of workspace API keys, from the same server secret as integrations but its own HKDF context.
 * Rotating that secret invalidates every API key.
 */
export function deriveApiKeyHmacKey(secret?: string): Buffer {
  return Buffer.from(crypto.hkdfSync('sha512', getRawSecretMaterial(secret), 'qualyx-api-keys-v1', 'hmac-sha512', 64));
}

function deriveV2Key(secret?: string): Buffer {
  const material = getRawSecretMaterial(secret);
  return Buffer.from(
    crypto.hkdfSync('sha256', material, 'qualyx-integration-salt-v2', 'qualyx-integrations-aes256gcm', 32),
  );
}

/**
 * Encrypts a plaintext JSON/string payload with AES-256-GCM + HKDF-derived key (v2)
 * and optional GCM Additional Authenticated Data (e.g. integration row ID + type).
 */
export function encryptSecret(plaintext: string, secret?: string, aad?: string): string {
  const key = deriveV2Key(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  if (aad) {
    cipher.setAAD(Buffer.from(aad, 'utf8'));
  }
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${V2_PREFIX}:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypts v2 (HKDF + optional AAD) or legacy v1 AES-256-GCM ciphertext back to plaintext.
 */
export function decryptSecret(ciphertext: string, secret?: string, aad?: string): string {
  const parts = ciphertext.split(':');
  if (parts.length !== 4 || (parts[0] !== V1_PREFIX && parts[0] !== V2_PREFIX)) {
    throw new Error('Invalid encrypted secret format');
  }
  const [version, ivB64, tagB64, dataB64] = parts;
  const key = version === V2_PREFIX ? deriveV2Key(secret) : deriveV1Key(secret);
  const iv = Buffer.from(ivB64, 'base64');
  const authTag = Buffer.from(tagB64, 'base64');
  const encrypted = Buffer.from(dataB64, 'base64');
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  if (version === V2_PREFIX && aad) {
    decipher.setAAD(Buffer.from(aad, 'utf8'));
  }
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString('utf8');
}

/**
 * Mask a secret string keeping only minimal prefix/suffix for safe UI display.
 */
export function maskSecretValue(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 6) return '••••••';
  return `${trimmed.slice(0, 3)}••••${trimmed.slice(-3)}`;
}

/**
 * Mask a webhook URL keeping ONLY protocol + host (never leaking secret path tokens).
 */
export function maskUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}/••••`;
  } catch {
    return '••••••';
  }
}

/**
 * Build safe non-secret preview metadata for UI display of any integration channel.
 */
export function buildIntegrationPreview(
  type: string,
  config: Record<string, unknown>,
): Record<string, unknown> {
  switch (type) {
    case 'slack':
      return {
        webhook: typeof config.webhook_url === 'string' ? maskUrl(config.webhook_url) : '',
        channel: typeof config.channel === 'string' && config.channel ? config.channel : undefined,
      };
    case 'teams':
      return {
        webhook: typeof config.webhook_url === 'string' ? maskUrl(config.webhook_url) : '',
      };
    case 'telegram':
      return {
        chat_id: typeof config.chat_id === 'string' ? config.chat_id : String(config.chat_id ?? ''),
        bot_token: typeof config.bot_token === 'string' ? maskSecretValue(config.bot_token) : '',
        thread_id: config.message_thread_id ? String(config.message_thread_id) : undefined,
      };
    case 'email':
      if (config.provider === 'cloudflare') {
        return {
          provider: 'cloudflare',
          account_id: typeof config.cf_account_id === 'string' ? config.cf_account_id : '',
          api_token: typeof config.cf_api_token === 'string' ? maskSecretValue(config.cf_api_token) : '',
          from: typeof config.from === 'string' ? config.from : '',
          to: Array.isArray(config.to) ? config.to : [],
        };
      }
      return {
        smtp_host: typeof config.smtp_host === 'string' ? config.smtp_host : '',
        smtp_port: Number(config.smtp_port ?? 587),
        from: typeof config.from === 'string' ? config.from : '',
        to: Array.isArray(config.to) ? config.to : [],
      };
    case 'sms': {
      const toList = Array.isArray(config.to)
        ? config.to.map((n) => maskSecretValue(String(n)))
        : typeof config.to === 'string'
        ? [maskSecretValue(config.to)]
        : [];
      return {
        provider: typeof config.provider === 'string' ? config.provider : 'twilio',
        from: typeof config.from === 'string' ? config.from : undefined,
        to: toList,
        webhook: typeof config.webhook_url === 'string' ? maskUrl(config.webhook_url) : undefined,
      };
    }
    case 'webhook':
      return {
        url: typeof config.url === 'string' ? maskUrl(config.url) : '',
        signed: Boolean(config.secret),
      };
    case 'mailosaur':
      return {
        server_id: typeof config.server_id === 'string' ? config.server_id : '',
        api_key: typeof config.api_key === 'string' ? maskSecretValue(config.api_key) : '',
      };
    default:
      return {};
  }
}
