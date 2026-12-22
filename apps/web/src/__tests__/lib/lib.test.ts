import { describe, it, expect, afterEach } from 'vitest';
import { computeNextRunAt, previewNextRuns, validateCron } from '@/lib/cron';
import { getAppBaseUrl, isValidUuid, parseJsonBody } from '@/lib/http';
import { normalizeChannelConfig, validateChannelConfig } from '@/lib/integrations';

describe('cron helpers', () => {
  it('accepts five-field cron and rejects nonsense', () => {
    expect(validateCron('0 9 * * 1-5')).toEqual({ valid: true });
    expect(validateCron('61 * * * *').valid).toBe(false);
  });

  it('rejects random H values but not day names', () => {
    for (const cron of ['H * * * *', 'H/15 * * * *', '0 H(0-5) * * *', '0,H * * * *', '0-H * * * *', '1H(0-9) * * * *']) {
      expect(validateCron(cron).valid).toBe(false);
    }
    expect(validateCron('0 9 * * THU').valid).toBe(true);
  });

  it('computes the next weekday run', () => {
    const friday = new Date('2026-12-04T10:00:00');
    expect(computeNextRunAt('0 9 * * 1-5', friday).getDay()).toBe(1);
    expect(previewNextRuns('*/15 * * * *', 3, new Date('2026-12-06T10:01:00')).map((d) => d.getMinutes())).toEqual([15, 30, 45]);
  });
});

describe('http helpers', () => {
  afterEach(() => {
    delete process.env.APP_URL;
  });

  it('checks UUIDs', () => {
    expect(isValidUuid(crypto.randomUUID())).toBe(true);
    expect(isValidUuid("1' or '1'='1")).toBe(false);
    expect(isValidUuid(42)).toBe(false);
  });

  it('drops a trailing slash from the app URL', () => {
    process.env.APP_URL = 'https://qa.example.com/';
    expect(getAppBaseUrl()).toBe('https://qa.example.com');
  });

  it('answers invalid JSON with a 400 response', async () => {
    const result = await parseJsonBody(new Request('http://x', { method: 'POST', body: '{' }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(400);
  });
});

describe('integration config', () => {
  it('keeps only known fields and trims them', () => {
    expect(normalizeChannelConfig('mailosaur', { api_key: ' k ', server_id: ' abcd1234 ', api_base_url: 'http://evil' })).toEqual({
      api_key: 'k',
      server_id: 'abcd1234',
    });
    expect(normalizeChannelConfig('webhook', { url: ' https://h.example.com ', extra: 1 })).toEqual({ url: 'https://h.example.com' });
    expect(normalizeChannelConfig('unknown', { a: 1 })).toEqual({});
  });

  it('splits recipient lists and defaults SMTP settings', () => {
    const email = normalizeChannelConfig('email', { to: 'a@example.com, b@example.com', smtp_port: '465' });
    expect(email).toMatchObject({ provider: 'smtp', to: ['a@example.com', 'b@example.com'], smtp_port: 465, smtp_secure: true });
  });

  it('validates required fields per type', async () => {
    expect(await validateChannelConfig('mailosaur', { api_key: 'k', server_id: 'abcd1234' })).toBeNull();
    expect(await validateChannelConfig('mailosaur', { api_key: '', server_id: 'abcd1234' })).toMatch(/API key/);
    expect(await validateChannelConfig('telegram', { bot_token: 't' })).toMatch(/chat_id/);
    expect(await validateChannelConfig('slack', { webhook_url: 'https://hooks.slack.com/services/T/B/X' })).toBeNull();
    expect(await validateChannelConfig('slack', { webhook_url: 'https://hooks.slack.com.evil.example/x' })).not.toBeNull();
    expect(await validateChannelConfig('pager', {})).toBe('Unsupported integration type');
  });
});
