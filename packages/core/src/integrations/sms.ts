import type { RunResult, SmsConfig, QualyxConfig } from '../types/index.js';
import { safeOutboundFetch } from '../url-guard.js';

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

/**
 * SMS notification integration (Twilio REST API or custom SMS Gateway Webhook).
 */
export class SmsNotifier {
  private config: SmsConfig;

  constructor(config: SmsConfig) {
    this.config = config;
  }

  shouldNotify(runResult: RunResult): boolean {
    const hasFailed = runResult.failed > 0;
    if (hasFailed && this.config.on_failure) return true;
    if (!hasFailed && this.config.on_success) return true;
    return false;
  }

  buildText(runResult: RunResult, organizationName: string, reportUrl?: string): string {
    const hasFailed = runResult.failed > 0;
    const status = hasFailed ? 'FAILED' : 'PASSED';
    const firstErr = hasFailed
      ? runResult.results.find((r) => r.status === 'failed')?.error
      : undefined;
    const parts = [
      `[Qualyx] ${status}: ${organizationName.slice(0, 60)} (${runResult.passed}/${runResult.totalTests} passed, ${formatDuration(runResult.duration)})`,
    ];
    if (firstErr) {
      parts.push(`Err: ${firstErr.slice(0, 80)}`);
    }
    if (reportUrl) {
      parts.push(reportUrl);
    }
    return parts.join(' | ');
  }

  async send(runResult: RunResult, organizationName: string, reportUrl?: string): Promise<void> {
    if (!this.shouldNotify(runResult)) return;
    const body = this.buildText(runResult, organizationName, reportUrl);
    await this.sendTextToAll(body, {
      status: runResult.failed > 0 ? 'failed' : 'passed',
      runId: runResult.runId,
      reportUrl,
    });
  }

  async sendTextToAll(
    message: string,
    meta?: { status?: string; runId?: string; reportUrl?: string },
  ): Promise<void> {
    if (this.config.provider === 'webhook') {
      if (!this.config.webhook_url) {
        throw new Error('SMS webhook_url is required when provider is webhook');
      }
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.config.auth_token) {
        headers.Authorization = `Bearer ${this.config.auth_token}`;
      }
      const response = await safeOutboundFetch(this.config.webhook_url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          to: this.config.to,
          from: this.config.from,
          message,
          status: meta?.status ?? 'info',
          run_id: meta?.runId ?? null,
          report_url: meta?.reportUrl ?? null,
        }),
      });
      if (!response.ok) {
        throw new Error(`SMS webhook notification failed: HTTP ${response.status}`);
      }
      return;
    }

    // Twilio REST API
    if (!this.config.account_sid || !this.config.auth_token || !this.config.from) {
      throw new Error('Twilio SMS requires account_sid, auth_token, and from number');
    }
    const base = (this.config.api_base_url || 'https://api.twilio.com').replace(/\/$/, '');
    const endpoint = `${base}/2010-04-01/Accounts/${encodeURIComponent(this.config.account_sid)}/Messages.json`;
    const authHeader = 'Basic ' + Buffer.from(`${this.config.account_sid}:${this.config.auth_token}`).toString('base64');

    const failedRecipients: string[] = [];
    let deliveredCount = 0;
    for (const recipient of this.config.to) {
      const form = new URLSearchParams({
        From: this.config.from,
        To: recipient,
        Body: message,
      });
      const response = await safeOutboundFetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
      });
      if (!response.ok) {
        failedRecipients.push(`HTTP ${response.status}`);
      } else {
        deliveredCount++;
      }
    }
    if (failedRecipients.length > 0) {
      throw new Error(
        `Twilio SMS partial/full failure (${deliveredCount}/${this.config.to.length} delivered): ${failedRecipients.join(', ')}`,
      );
    }
  }
}

export async function sendSmsNotification(
  runResult: RunResult,
  config: QualyxConfig,
  reportUrl?: string,
): Promise<void> {
  const smsConfig = config.notifications?.sms;
  if (!smsConfig) return;
  const notifier = new SmsNotifier(smsConfig);
  await notifier.send(runResult, config.organization.name, reportUrl);
}
