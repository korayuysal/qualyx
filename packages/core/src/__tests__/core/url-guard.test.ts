import { describe, it, expect } from 'vitest';
import {
  isHttpUrl,
  isPrivateOrReservedIp,
  validateChannelHostAllowlist,
  assertSafeOutboundUrl,
} from '../../url-guard.js';

describe('URL Guard & SSRF Defense', () => {
  it('accepts strictly http(s) URLs and rejects javascript:/file:/data:', () => {
    expect(isHttpUrl('https://app.example.com/login')).toBe(true);
    expect(isHttpUrl('http://localhost:3000')).toBe(true);
    expect(isHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isHttpUrl('file:///proc/self/environ')).toBe(false);
    expect(isHttpUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
  });

  it('detects loopback, RFC1918, CGNAT, cloud metadata, and IPv6 ULA/link-local addresses', () => {
    expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('10.0.0.5')).toBe(true);
    expect(isPrivateOrReservedIp('172.16.4.1')).toBe(true);
    expect(isPrivateOrReservedIp('192.168.1.10')).toBe(true);
    expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedIp('100.64.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('0.0.0.0')).toBe(true);
    expect(isPrivateOrReservedIp('::1')).toBe(true);
    expect(isPrivateOrReservedIp('fc00::1')).toBe(true);
    expect(isPrivateOrReservedIp('fe80::1')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:169.254.169.254')).toBe(true);

    // Public IPs pass
    expect(isPrivateOrReservedIp('1.1.1.1')).toBe(false);
    expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false);
    expect(isPrivateOrReservedIp('91.98.196.67')).toBe(false);
  });

  it('enforces strict Slack and Microsoft Teams host allowlists', () => {
    expect(validateChannelHostAllowlist('slack', 'https://hooks.slack.com/services/T/B/X')).toBeNull();
    expect(validateChannelHostAllowlist('slack', 'http://hooks.slack.com/services/T/B/X')).toContain('https');
    expect(validateChannelHostAllowlist('slack', 'https://evil.example.com/services/T/B/X')).toContain('hooks.slack.com');

    expect(
      validateChannelHostAllowlist('teams', 'https://acme.webhook.office.com/webhookb2/abc'),
    ).toBeNull();
    expect(
      validateChannelHostAllowlist('teams', 'https://prod-12.westeurope.logic.azure.com/workflows/abc'),
    ).toBeNull();
    expect(validateChannelHostAllowlist('teams', 'https://169.254.169.254/latest/meta-data')).toContain('webhook.office.com');
  });

  it('rejects private/loopback outbound URLs when allowPrivateInTest is false', async () => {
    await expect(
      assertSafeOutboundUrl('https://127.0.0.1/admin', { requireHttps: true, allowPrivateInTest: false }),
    ).rejects.toThrow(/private or reserved/i);
    await expect(
      assertSafeOutboundUrl('https://169.254.169.254/latest/meta-data', { requireHttps: true, allowPrivateInTest: false }),
    ).rejects.toThrow(/private or reserved/i);
    await expect(
      assertSafeOutboundUrl('https://localhost:5432', { requireHttps: true, allowPrivateInTest: false }),
    ).rejects.toThrow(/local or internal/i);
    await expect(
      assertSafeOutboundUrl('http://example.com/hook', { requireHttps: true, allowPrivateInTest: false }),
    ).rejects.toThrow(/https/i);
    await expect(
      assertSafeOutboundUrl('https://[::1]/admin', { requireHttps: true, allowPrivateInTest: false }),
    ).rejects.toThrow(/private or reserved/i);
    await expect(
      assertSafeOutboundUrl('https://[2606:4700:4700::1111]/hook', { requireHttps: true, allowPrivateInTest: false }),
    ).resolves.toBeInstanceOf(URL);
  });
});
