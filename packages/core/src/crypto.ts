import crypto from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const VERSION_PREFIX = 'v1';

function deriveKey(secret?: string): Buffer {
  const material =
    secret ||
    process.env.QUALYX_ENCRYPTION_KEY ||
    process.env.AUTH_SECRET ||
    'qualyx-dev-encryption-key-change-in-prod';
  return crypto.createHash('sha256').update(material).digest();
}

/**
 * Encrypts a plaintext JSON/string payload with AES-256-GCM.
 */
export function encryptSecret(plaintext: string, secret?: string): string {
  const key = deriveKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${VERSION_PREFIX}:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypts a v1 AES-256-GCM ciphertext back to plaintext.
 */
export function decryptSecret(ciphertext: string, secret?: string): string {
  const parts = ciphertext.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION_PREFIX) {
    throw new Error('Invalid encrypted secret format');
  }
  const [, ivB64, tagB64, dataB64] = parts;
  const key = deriveKey(secret);
  const iv = Buffer.from(ivB64, 'base64');
  const authTag = Buffer.from(tagB64, 'base64');
  const encrypted = Buffer.from(dataB64, 'base64');
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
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
 * Mask a URL keeping protocol + host + tail.
 */
export function maskUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const tail = u.pathname.length > 8 ? `…${u.pathname.slice(-6)}` : u.pathname;
    return `${u.protocol}//${u.host}${tail}`;
  } catch {
    return maskSecretValue(raw);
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
    default:
      return {};
  }
}
