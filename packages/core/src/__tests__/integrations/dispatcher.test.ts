import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  shouldTriggerPolicy,
  dispatchAllStoredIntegrations,
  type StoredIntegrationRecord,
} from '../../integrations/dispatcher.js';
import { EmailNotifier } from '../../integrations/email.js';
import { SlackNotifier } from '../../integrations/slack.js';
import { TelegramNotifier } from '../../integrations/telegram.js';
import type { RunResult } from '../../types/index.js';

global.fetch = vi.fn();

const passingRun: RunResult = {
  runId: 'run-pass-1',
  startedAt: new Date().toISOString(),
  completedAt: new Date().toISOString(),
  duration: 1200,
  totalTests: 2,
  passed: 2,
  failed: 0,
  skipped: 0,
  environment: 'prod',
  results: [],
};

const failingRun: RunResult = {
  ...passingRun,
  runId: 'run-fail-1',
  passed: 1,
  failed: 1,
  results: [
    {
      ruleId: 'r1',
      ruleName: 'Check <script>alert(1)</script> <!channel>',
      appName: '<b>App</b>',
      status: 'failed',
      severity: 'critical',
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      duration: 500,
      steps: [],
      validations: [],
      error: 'A'.repeat(2000) + ' <img src=x onerror=alert(1)>',
      retryCount: 0,
    },
  ],
};

describe('Notification Dispatcher, Policy Scoping, and Escaping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('evaluates trigger policies accurately', () => {
    expect(shouldTriggerPolicy('failure', failingRun)).toBe(true);
    expect(shouldTriggerPolicy('failure', passingRun)).toBe(false);
    expect(shouldTriggerPolicy('success', passingRun)).toBe(true);
    expect(shouldTriggerPolicy('success', failingRun)).toBe(false);
    expect(shouldTriggerPolicy('always', passingRun)).toBe(true);
    expect(shouldTriggerPolicy('always', failingRun)).toBe(true);
  });

  it('skips disabled integrations and scopes overridePolicy strictly to bound channel IDs', async () => {
    vi.mocked(fetch).mockResolvedValue({ ok: true, status: 200 } as Response);

    const boundChannel: StoredIntegrationRecord = {
      id: 'id-bound',
      type: 'slack',
      name: 'Bound Slack',
      enabled: true,
      notifyOn: 'failure',
      config: { webhook_url: 'https://hooks.slack.com/services/A/B/C' },
    };
    const defaultChannel: StoredIntegrationRecord = {
      id: 'id-default',
      type: 'slack',
      name: 'Default Failure-Only Slack',
      enabled: true,
      notifyOn: 'failure',
      config: { webhook_url: 'https://hooks.slack.com/services/D/E/F' },
    };
    const disabledChannel: StoredIntegrationRecord = {
      id: 'id-disabled',
      type: 'slack',
      name: 'Disabled Slack',
      enabled: false,
      notifyOn: 'always',
      config: { webhook_url: 'https://hooks.slack.com/services/G/H/I' },
    };

    // On a passing run with overridePolicy='always' ONLY for id-bound:
    // - id-bound sends
    // - id-default keeps its own 'failure' policy -> skipped
    // - id-disabled is disabled -> skipped
    const outcomes = await dispatchAllStoredIntegrations(
      [boundChannel, defaultChannel, disabledChannel],
      passingRun,
      'Passing Flow',
      'https://qualyx.example.com/runs/1',
      { overridePolicy: 'always', overridePolicyForIds: new Set(['id-bound']) },
    );

    const byId = new Map(outcomes.map((o) => [o.integrationId, o.status]));
    expect(byId.get('id-bound')).toBe('sent');
    expect(byId.get('id-default')).toBe('skipped');
    expect(byId.get('id-disabled')).toBe('skipped');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('sends a stored Cloudflare Email integration through the Cloudflare API', async () => {
    vi.mocked(fetch).mockResolvedValue(
      new Response(JSON.stringify({ success: true, result: { delivered: ['qa@example.com'] } }), { status: 200 }),
    );
    const cloudflare: StoredIntegrationRecord = {
      id: 'id-cf',
      type: 'email',
      name: 'Cloudflare mail',
      enabled: true,
      notifyOn: 'always',
      config: {
        provider: 'cloudflare',
        cf_account_id: '0123456789abcdef0123456789abcdef',
        cf_api_token: 'cf-token',
        from: 'qualyx@example.com',
        to: ['qa@example.com'],
      },
    };

    const [outcome] = await dispatchAllStoredIntegrations([cloudflare], passingRun, 'Flow');

    expect(outcome.status).toBe('sent');
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/email/sending/send');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer cf-token');
    expect(JSON.parse(String(init.body))).toMatchObject({ from: 'qualyx@example.com', to: ['qa@example.com'] });
  });

  it('escapes HTML in email reports and blocks javascript: report URLs', () => {
    const email = new EmailNotifier({
      smtp_host: 'smtp.example.com',
      smtp_port: 587,
      smtp_secure: false,
      smtp_user: 'user',
      smtp_pass: 'pass',
      from: 'qa@example.com',
      to: ['dev@example.com'],
      on_failure: true,
      on_success: false,
      subject_prefix: '[Qualyx]',
    });
    const html = email.buildHtmlBody(failingRun, '<script>xss()</script>', 'javascript:alert(1)');
    expect(html).not.toContain('<script>xss()</script>');
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    expect(html).not.toContain('javascript:alert(1)');
    expect(html).toContain('&lt;script&gt;xss()&lt;/script&gt;');
  });

  it('escapes Slack mrkdwn special mentions and caps Telegram message length under 4096 chars', () => {
    const slack = new SlackNotifier({
      webhook_url: 'https://hooks.slack.com/services/T/B/X',
      on_failure: true,
      on_success: false,
    });
    const slackMsg = slack.buildMessage(failingRun, '<!everyone> Org');
    expect(JSON.stringify(slackMsg)).not.toContain('<!channel>');
    expect(JSON.stringify(slackMsg)).not.toContain('<!everyone>');

    const tg = new TelegramNotifier({
      bot_token: '123:abc',
      chat_id: '-1001',
      on_failure: true,
      on_success: false,
    });
    const tgMsg = tg.buildMessage(failingRun, 'Huge Failure Run', 'https://qualyx.example.com/runs/1');
    expect(tgMsg.text.length).toBeLessThanOrEqual(4096);
    expect(tgMsg.text).toContain('Open Full QA Report');
  });
});
