import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TelegramNotifier } from '../../integrations/telegram.js';
import type { RunResult, TelegramConfig } from '../../types/index.js';

global.fetch = vi.fn();

describe('TelegramNotifier', () => {
  const baseConfig: TelegramConfig = {
    bot_token: '123456:TEST-TOKEN',
    chat_id: '-100999888777',
    on_failure: true,
    on_success: false,
  };

  const failedRun: RunResult = {
    runId: 'run-tg-001',
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    duration: 4200,
    totalTests: 4,
    passed: 3,
    failed: 1,
    skipped: 0,
    environment: 'production',
    results: [
      {
        ruleId: 'r1',
        ruleName: 'Checkout <Total> & Tax',
        appName: 'shop',
        status: 'failed',
        severity: 'critical',
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        duration: 2100,
        steps: [],
        validations: [],
        error: 'Expected $49.00 but got <null>',
        retryCount: 1,
      },
    ],
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('respects on_failure and on_success flags', () => {
    const notifier = new TelegramNotifier(baseConfig);
    expect(notifier.shouldNotify(failedRun)).toBe(true);
    expect(notifier.shouldNotify({ ...failedRun, failed: 0, passed: 4 })).toBe(false);

    const alwaysNotifier = new TelegramNotifier({ ...baseConfig, on_success: true });
    expect(alwaysNotifier.shouldNotify({ ...failedRun, failed: 0, passed: 4 })).toBe(true);
  });

  it('builds HTML-escaped message with report link and thread ID', () => {
    const notifier = new TelegramNotifier({ ...baseConfig, message_thread_id: '42' });
    const msg = notifier.buildMessage(failedRun, 'Checkout Flow', 'https://qualyx.korayuysal.com/runs/run-tg-001');

    expect(msg.chat_id).toBe('-100999888777');
    expect(msg.parse_mode).toBe('HTML');
    expect(msg.message_thread_id).toBe(42);
    expect(msg.text).toContain('Qualyx QA Run FAILED');
    expect(msg.text).toContain('Checkout &lt;Total&gt; &amp; Tax');
    expect(msg.text).toContain('Expected $49.00 but got &lt;null&gt;');
    expect(msg.text).toContain('https://qualyx.korayuysal.com/runs/run-tg-001');
  });

  it('dispatches POST request to Telegram Bot API', async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => '{"ok":true}',
    } as Response);

    const notifier = new TelegramNotifier(baseConfig);
    await notifier.send(failedRun, 'Checkout Flow', 'https://qualyx.korayuysal.com/runs/run-tg-001');

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe('https://api.telegram.org/bot123456:TEST-TOKEN/sendMessage');
    expect(init?.method).toBe('POST');
  });

  it('throws clear error when Telegram API rejects request', async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 400,
      text: async () => 'Bad Request: chat not found',
    } as Response);

    const notifier = new TelegramNotifier(baseConfig);
    await expect(notifier.send(failedRun, 'Checkout Flow')).rejects.toThrow(
      'Telegram notification failed: 400 Bad Request: chat not found',
    );
  });
});
