import type { RunResult, TelegramConfig, QualyxConfig } from '../types/index.js';
import { isHttpUrl, safeOutboundFetch } from '../url-guard.js';

export interface TelegramMessagePayload {
  chat_id: string;
  text: string;
  parse_mode: 'HTML';
  disable_web_page_preview?: boolean;
  message_thread_id?: number;
}

const MAX_TELEGRAM_TEXT_LENGTH = 3950;
const MAX_ERROR_SNIPPET_LENGTH = 280;

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}

function truncateText(input: string, maxLen: number): string {
  if (input.length <= maxLen) return input;
  return `${input.slice(0, maxLen - 1)}…`;
}

/**
 * Telegram Bot API notification integration for Qualyx test results.
 */
export class TelegramNotifier {
  private config: TelegramConfig;

  constructor(config: TelegramConfig) {
    this.config = config;
  }

  shouldNotify(runResult: RunResult): boolean {
    const hasFailed = runResult.failed > 0;
    if (hasFailed && this.config.on_failure) return true;
    if (!hasFailed && this.config.on_success) return true;
    return false;
  }

  buildMessage(runResult: RunResult, organizationName: string, reportUrl?: string): TelegramMessagePayload {
    const hasFailed = runResult.failed > 0;
    const icon = hasFailed ? '❌' : '✅';
    const statusText = hasFailed ? 'FAILED' : 'PASSED';
    const passRate = runResult.totalTests > 0
      ? Math.round((runResult.passed / runResult.totalTests) * 100)
      : 0;

    const lines: string[] = [
      `${icon} <b>Qualyx QA Run ${statusText}</b>`,
      `<b>Scenario:</b> ${escapeHtml(truncateText(organizationName, 160))}`,
      `<b>Environment:</b> ${escapeHtml(runResult.environment)}`,
      `<b>Results:</b> ${runResult.passed}/${runResult.totalTests} passed (${passRate}%) · ${runResult.failed} failed · ${formatDuration(runResult.duration)}`,
    ];

    if (hasFailed) {
      const failedTests = runResult.results.filter((r) => r.status === 'failed');
      if (failedTests.length > 0) {
        lines.push('');
        lines.push('<b>Failed Checks:</b>');
        for (const t of failedTests.slice(0, 5)) {
          const safeName = escapeHtml(truncateText(t.ruleName, 120));
          const safeErr = escapeHtml(truncateText(t.error || 'Check failed', MAX_ERROR_SNIPPET_LENGTH));
          lines.push(`• <b>${safeName}</b>: ${safeErr}`);
        }
        if (failedTests.length > 5) {
          lines.push(`<i>…and ${failedTests.length - 5} more</i>`);
        }
      }
    }

    const safeReportLine =
      reportUrl && isHttpUrl(reportUrl)
        ? `\n\n📄 <a href="${escapeHtml(reportUrl)}">Open Full QA Report</a>`
        : '';

    // Assemble lines strictly within Telegram's 4096-char limit without ever slicing mid-HTML tag or entity
    const maxMainLen = MAX_TELEGRAM_TEXT_LENGTH - safeReportLine.length;
    const kept: string[] = [];
    let currentLen = 0;
    for (const line of lines) {
      const addLen = kept.length === 0 ? line.length : line.length + 1;
      if (currentLen + addLen <= maxMainLen) {
        kept.push(line);
        currentLen += addLen;
      } else {
        const suffix = '\n<i>…truncated</i>';
        if (currentLen + suffix.length <= maxMainLen) {
          kept.push('<i>…truncated</i>');
        }
        break;
      }
    }
    const text = kept.join('\n') + safeReportLine;

    const payload: TelegramMessagePayload = {
      chat_id: this.config.chat_id,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: false,
    };

    if (this.config.message_thread_id !== undefined && this.config.message_thread_id !== '') {
      const threadNum = Number(this.config.message_thread_id);
      if (Number.isInteger(threadNum) && threadNum > 0) {
        payload.message_thread_id = threadNum;
      }
    }

    return payload;
  }

  async send(runResult: RunResult, organizationName: string, reportUrl?: string): Promise<void> {
    if (!this.shouldNotify(runResult)) return;
    const payload = this.buildMessage(runResult, organizationName, reportUrl);
    await this.dispatchPayload(payload);
  }

  private async dispatchPayload(payload: TelegramMessagePayload): Promise<void> {
    if (!/^[A-Za-z0-9:_-]+$/.test(this.config.bot_token)) {
      throw new Error('Invalid Telegram bot_token format');
    }
    const base = (this.config.api_base_url || 'https://api.telegram.org').replace(/\/$/, '');
    const endpoint = `${base}/bot${this.config.bot_token}/sendMessage`;
    const response = await safeOutboundFetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      throw new Error(`Telegram notification failed: HTTP ${response.status}`);
    }
  }
}

export async function sendTelegramNotification(
  runResult: RunResult,
  config: QualyxConfig,
  reportUrl?: string,
): Promise<void> {
  const telegramConfig = config.notifications?.telegram;
  if (!telegramConfig) return;
  const notifier = new TelegramNotifier(telegramConfig);
  await notifier.send(runResult, config.organization.name, reportUrl);
}
