import { describe, it, expect } from 'vitest';
import {
  encryptSecret,
  decryptSecret,
  buildIntegrationPreview,
} from '../../crypto.js';

describe('Integration Credential Encryption & Masking', () => {
  const secretKey = 'unit-test-master-secret-key-2026';

  it('round-trips JSON secrets with unique random IVs per encryption', () => {
    const payload = JSON.stringify({ bot_token: '123456:AAH-SUPER-SECRET', chat_id: '-100123' });
    const c1 = encryptSecret(payload, secretKey);
    const c2 = encryptSecret(payload, secretKey);

    expect(c1).toMatch(/^v2:/);
    expect(c1).not.toBe(c2);
    expect(c1).not.toContain('SUPER-SECRET');
    expect(decryptSecret(c1, secretKey)).toBe(payload);
    expect(decryptSecret(c2, secretKey)).toBe(payload);

    // AAD binding rejects swapped row context
    const bound = encryptSecret(payload, secretKey, 'row-1:telegram');
    expect(decryptSecret(bound, secretKey, 'row-1:telegram')).toBe(payload);
    expect(() => decryptSecret(bound, secretKey, 'row-2:telegram')).toThrow();
  });

  it('rejects tampered ciphertexts and wrong keys', () => {
    const enc = encryptSecret('top-secret', secretKey);
    expect(() => decryptSecret(enc, 'wrong-key')).toThrow();
    const parts = enc.split(':');
    parts[3] = parts[3].slice(0, -2) + 'AA';
    expect(() => decryptSecret(parts.join(':'), secretKey)).toThrow();
  });

  it('builds safe previews without leaking raw tokens or passwords', () => {
    const tgPreview = buildIntegrationPreview('telegram', {
      bot_token: '987654321:AAH_SECRET_BOT_TOKEN',
      chat_id: '-100555',
    });
    expect(JSON.stringify(tgPreview)).not.toContain('AAH_SECRET_BOT_TOKEN');
    expect(tgPreview.chat_id).toBe('-100555');

    const smsPreview = buildIntegrationPreview('sms', {
      provider: 'twilio',
      account_sid: 'AC_SECRET',
      auth_token: 'TWILIO_AUTH_SECRET',
      from: '+15550001111',
      to: ['+420777123456'],
    });
    expect(JSON.stringify(smsPreview)).not.toContain('TWILIO_AUTH_SECRET');
    expect(JSON.stringify(smsPreview)).not.toContain('+420777123456');

    const emailPreview = buildIntegrationPreview('email', {
      smtp_host: 'smtp.resend.com',
      smtp_port: 587,
      smtp_user: 'resend',
      smtp_pass: 're_SECRET_API_KEY',
      from: 'qa@korayuysal.com',
      to: ['founder@korayuysal.com'],
    });
    expect(JSON.stringify(emailPreview)).not.toContain('re_SECRET_API_KEY');
    expect(emailPreview.smtp_host).toBe('smtp.resend.com');

    const cfPreview = buildIntegrationPreview('email', {
      provider: 'cloudflare',
      cf_account_id: '0123456789abcdef0123456789abcdef',
      cf_api_token: 'CF_SECRET_EMAIL_TOKEN',
      from: 'qa@korayuysal.com',
      to: ['founder@korayuysal.com'],
    });
    expect(JSON.stringify(cfPreview)).not.toContain('CF_SECRET_EMAIL_TOKEN');
    expect(cfPreview).toMatchObject({ provider: 'cloudflare', account_id: '0123456789abcdef0123456789abcdef' });
  });
});
