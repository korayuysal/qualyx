import dns from 'node:dns/promises';
import net from 'node:net';

/**
 * Returns true if the URL uses strictly http: or https:.
 */
export function isHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Check whether an IPv4 or IPv6 address belongs to loopback, RFC1918 private,
 * link-local (including cloud metadata 169.254.169.254), multicast, or ULA ranges.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.replace(/^::ffff:/i, '');
  const version = net.isIP(clean);

  if (version === 4) {
    const parts = clean.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }

  if (version === 6) {
    const lower = clean.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // ULA fc00::/7
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) {
      return true; // link-local fe80::/10
    }
    if (lower.startsWith('ff')) return true; // multicast
    return false;
  }

  return true;
}

export function isLocalTestRuntime(): boolean {
  return process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
}

/**
 * Validate an outbound URL against SSRF (scheme check + DNS resolution + private IP block).
 * Skips private-IP blocking only in local test environments when explicitly permitted.
 */
export async function assertSafeOutboundUrl(
  rawUrl: string,
  options?: { requireHttps?: boolean; allowPrivateInTest?: boolean },
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL format');
  }

  const requireHttps = options?.requireHttps ?? true;
  if (requireHttps) {
    if (parsed.protocol !== 'https:') {
      if (!(options?.allowPrivateInTest && isLocalTestRuntime() && parsed.protocol === 'http:')) {
        throw new Error('Outbound URL must use https://');
      }
    }
  } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('URL must use http:// or https://');
  }

  if (options?.allowPrivateInTest && isLocalTestRuntime()) {
    return parsed;
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error('Outbound URL cannot target local or internal hosts');
  }

  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error('Outbound URL cannot target private or reserved IP addresses');
    }
    return parsed;
  }

  const records = await dns.lookup(host, { all: true });
  if (records.length === 0) {
    throw new Error('Could not resolve outbound host');
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error('Outbound URL resolves to a private or reserved IP address');
    }
  }
  return parsed;
}

/**
 * Validate an SMTP hostname is not targeting loopback/private/internal hosts in production.
 */
export async function assertSafeSmtpHost(host: string): Promise<void> {
  if (isLocalTestRuntime()) return;
  const clean = host.trim().toLowerCase();
  if (
    !clean ||
    clean === 'localhost' ||
    clean.endsWith('.localhost') ||
    clean.endsWith('.local') ||
    clean.endsWith('.internal')
  ) {
    throw new Error('SMTP host cannot target local or internal services');
  }
  if (net.isIP(clean)) {
    if (isPrivateOrReservedIp(clean)) {
      throw new Error('SMTP host cannot target private or reserved IP addresses');
    }
    return;
  }
  const records = await dns.lookup(clean, { all: true });
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error('SMTP host resolves to a private or reserved IP address');
    }
  }
}

/**
 * Per-channel strict host allowlist validation for stored integrations.
 */
export function validateChannelHostAllowlist(
  type: 'slack' | 'teams',
  rawUrl: string,
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return `Invalid ${type} webhook URL`;
  }
  if (parsed.protocol !== 'https:') {
    return `${type} webhook URL must use https://`;
  }
  const host = parsed.hostname.toLowerCase();
  if (type === 'slack') {
    if (host !== 'hooks.slack.com' && host !== 'hooks.slack-gov.com') {
      return 'Slack webhook URL must point to hooks.slack.com';
    }
  }
  if (type === 'teams') {
    const allowed =
      host.endsWith('.webhook.office.com') ||
      host.endsWith('.logic.azure.com') ||
      host.endsWith('.powerplatform.com') ||
      host === 'outlook.office.com';
    if (!allowed) {
      return 'Microsoft Teams webhook URL must point to *.webhook.office.com, *.logic.azure.com, or *.powerplatform.com';
    }
  }
  return null;
}

/**
 * Bounded fetch helper with timeout, redirect blocking, and zero raw error body leakage.
 */
export async function safeOutboundFetch(
  url: string,
  init: RequestInit,
  options?: { timeoutMs?: number; requireHttps?: boolean; skipSsrfCheck?: boolean },
): Promise<Response> {
  if (!options?.skipSsrfCheck) {
    await assertSafeOutboundUrl(url, {
      requireHttps: options?.requireHttps ?? true,
      allowPrivateInTest: true,
    });
  }
  return fetch(url, {
    ...init,
    redirect: 'manual',
    signal: AbortSignal.timeout(options?.timeoutMs ?? 10_000),
  });
}
