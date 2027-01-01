import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { QualyxConfigSchema } from '@qualyx/core';
import type { RunResult } from '@qualyx/core';
import { processIntegrations, formatSaveWarning } from '../../../cli/commands/run.js';

const NOW = new Date().toISOString();

function makeRun(failed: number): RunResult {
  return {
    runId: 'run-cli-001',
    startedAt: NOW,
    completedAt: NOW,
    duration: 1000,
    totalTests: 2,
    passed: 2 - failed,
    failed,
    skipped: 0,
    environment: 'production',
    results:
      failed > 0
        ? [
            {
              ruleId: 'r1',
              ruleName: 'Checkout',
              appName: 'shop',
              status: 'failed',
              severity: 'critical',
              startedAt: NOW,
              completedAt: NOW,
              duration: 500,
              steps: [],
              validations: [],
              error: 'boom',
              retryCount: 0,
            },
          ]
        : [],
  };
}

function makeConfig(notifications: Record<string, unknown>) {
  return QualyxConfigSchema.parse({
    organization: { name: 'Test' },
    apps: [{ name: 'shop', url: 'https://example.com', rules: [{ id: 'r1', name: 'Checkout', steps: ['Buy'] }] }],
    notifications,
  });
}

describe('processIntegrations', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  const fetchMock = vi.fn();

  const output = () => logSpy.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n');

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it('sends Telegram notifications', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => '{"ok":true}' });
    const config = makeConfig({
      telegram: {
        bot_token: '123456:TEST',
        chat_id: '-100',
        api_base_url: 'https://tg.test',
        on_failure: true,
        on_success: false,
      },
    });

    await processIntegrations(makeRun(1), config);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://tg.test/bot123456:TEST/sendMessage');
    expect(output()).toContain('Telegram notification sent');
  });

  it('sends SMS notifications through a webhook provider', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    const config = makeConfig({
      sms: { provider: 'webhook', webhook_url: 'https://sms.test/hook', to: ['+15551234567'] },
    });

    await processIntegrations(makeRun(1), config);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://sms.test/hook');
    expect(String(fetchMock.mock.calls[0][1].body)).toContain('+15551234567');
    expect(output()).toContain('SMS notification sent');
  });

  it('reports skipped channels as skipped, not sent', async () => {
    const config = makeConfig({
      slack: { webhook_url: 'https://hooks.slack.com/x', on_failure: true, on_success: false },
      telegram: { bot_token: '123456:TEST', chat_id: '-100', on_failure: true, on_success: false },
    });

    await processIntegrations(makeRun(0), config);

    expect(fetchMock).not.toHaveBeenCalled();
    const out = output();
    expect(out).toContain('Slack notification skipped');
    expect(out).toContain('Telegram notification skipped');
    expect(out).not.toContain('notification sent');
  });

  it('prints a warning when a channel fails and does not throw', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, text: async () => '' });
    const config = makeConfig({
      telegram: {
        bot_token: '123456:TEST',
        chat_id: '-100',
        api_base_url: 'https://tg.test',
      },
    });

    await expect(processIntegrations(makeRun(1), config)).resolves.toBeUndefined();

    const out = output();
    expect(out).toContain('Telegram notification failed: HTTP 500');
    expect(out).not.toContain('123456:TEST');
  });

  it('handles Mailosaur (skipped when on_failure is off)', async () => {
    const config = makeConfig({
      mailosaur: {
        api_key: 'key',
        server_id: 'srv1',
        to: 'qa@srv1.mailosaur.net',
        on_failure: false,
        on_success: false,
      },
    });

    await processIntegrations(makeRun(1), config);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(output()).toContain('Mailosaur notification skipped');
  });
});

describe('formatSaveWarning', () => {
  it('includes the error message', () => {
    expect(formatSaveWarning(new Error('boom'))).toContain('boom');
  });

  it('handles non-Error values', () => {
    expect(formatSaveWarning('disk full')).toContain('disk full');
  });
});
