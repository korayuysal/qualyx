import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SmsNotifier } from '../../integrations/sms.js';
import type { RunResult, SmsConfig } from '../../types/index.js';

global.fetch = vi.fn();

describe('SmsNotifier', () => {
  const failedRun: RunResult = {
    runId: 'run-sms-001',
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    duration: 1850,
    totalTests: 3,
    passed: 2,
    failed: 1,
    skipped: 0,
    environment: 'prod',
    results: [
      {
        ruleId: 'login-check',
        ruleName: 'Login Flow',
        appName: 'app',
        status: 'failed',
        severity: 'critical',
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        duration: 1850,
        steps: [],
        validations: [],
        error: 'Login button timed out after 30s',
        retryCount: 0,
      },
    ],
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('formats concise SMS summary with error and report link', () => {
    const cfg: SmsConfig = {
      provider: 'twilio',
      account_sid: 'AC123',
      auth_token: 'secret',
      from: '+15550001111',
      to: ['+15559998888'],
      on_failure: true,
      on_success: false,
    };
    const notifier = new SmsNotifier(cfg);
    const body = notifier.buildText(failedRun, 'Login Flow', 'https://qualyx.korayuysal.com/runs/run-sms-001');

    expect(body).toContain('[Qualyx] FAILED: Login Flow (2/3 passed, 1s)');
    expect(body).toContain('Err: Login button timed out after 30s');
    expect(body).toContain('https://qualyx.korayuysal.com/runs/run-sms-001');
  });

  it('sends Twilio form-urlencoded messages with Basic auth to all recipients', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      status: 201,
      text: async () => '{"sid":"SM123"}',
    } as Response);

    const cfg: SmsConfig = {
      provider: 'twilio',
      account_sid: 'AC999',
      auth_token: 'tok-xyz',
      from: '+15550001111',
      to: ['+15551112222', '+15553334444'],
      on_failure: true,
      on_success: false,
    };
    const notifier = new SmsNotifier(cfg);
    await notifier.send(failedRun, 'Login Flow', 'https://qualyx.korayuysal.com/runs/run-sms-001');

    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC999/Messages.json');
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      'Basic ' + Buffer.from('AC999:tok-xyz').toString('base64'),
    );
    expect(String(init?.body)).toContain('To=%2B15551112222');
  });

  it('sends JSON payload via custom SMS webhook gateway', async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => '{"queued":true}',
    } as Response);

    const cfg: SmsConfig = {
      provider: 'webhook',
      webhook_url: 'https://sms.internal.local/send',
      auth_token: 'gw-secret',
      to: ['+420777123456'],
      on_failure: true,
      on_success: false,
    };
    const notifier = new SmsNotifier(cfg);
    await notifier.send(failedRun, 'Login Flow');

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe('https://sms.internal.local/send');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer gw-secret');
    const sent = JSON.parse(String(init?.body));
    expect(sent.to).toEqual(['+420777123456']);
    expect(sent.status).toBe('failed');
  });
});
