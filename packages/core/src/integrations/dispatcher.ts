import crypto from 'node:crypto';
import type {
  RunResult,
  SlackConfig,
  TeamsConfig,
  TelegramConfig,
  EmailConfig,
  SmsConfig,
  GenericWebhookConfig,
} from '../types/index.js';
import { SlackNotifier } from './slack.js';
import { TeamsNotifier } from './teams.js';
import { TelegramNotifier } from './telegram.js';
import { EmailNotifier } from './email.js';
import { SmsNotifier } from './sms.js';
import { safeOutboundFetch } from '../url-guard.js';
import { checkMailosaurServer } from './mailosaur.js';

export type StoredIntegrationType = 'slack' | 'teams' | 'telegram' | 'email' | 'sms' | 'webhook' | 'mailosaur';

/** Integrations that are test tools, not places to send run reports. */
export const NON_NOTIFICATION_INTEGRATION_TYPES: ReadonlySet<StoredIntegrationType> = new Set(['mailosaur']);
export type NotifyPolicy = 'failure' | 'always' | 'success';

export interface StoredIntegrationRecord {
  id: string;
  type: StoredIntegrationType;
  name: string;
  enabled: boolean;
  notifyOn: NotifyPolicy;
  config: Record<string, unknown>;
}

export interface DispatchDeliveryOutcome {
  integrationId: string;
  channelType: StoredIntegrationType;
  channelName: string;
  status: 'sent' | 'failed' | 'skipped';
  error?: string;
}

function parseBooleanFlag(val: unknown, fallback: boolean): boolean {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  return fallback;
}

export function shouldTriggerPolicy(policy: NotifyPolicy, runResult: RunResult): boolean {
  const hasFailed = runResult.failed > 0;
  if (policy === 'always') return true;
  if (policy === 'failure') return hasFailed;
  if (policy === 'success') return !hasFailed;
  return false;
}

function policyFlags(policy: NotifyPolicy): { on_failure: boolean; on_success: boolean } {
  return {
    on_failure: policy === 'always' || policy === 'failure',
    on_success: policy === 'always' || policy === 'success',
  };
}

/**
 * Dispatch a QA run report to a single stored DB integration channel.
 */
export async function dispatchStoredIntegration(
  integration: StoredIntegrationRecord,
  runResult: RunResult,
  scenarioName: string,
  reportUrl?: string,
  options?: { overridePolicy?: NotifyPolicy; forceSend?: boolean; ignoreEnabled?: boolean },
): Promise<DispatchDeliveryOutcome> {
  if (NON_NOTIFICATION_INTEGRATION_TYPES.has(integration.type) || (!integration.enabled && !options?.ignoreEnabled)) {
    return {
      integrationId: integration.id,
      channelType: integration.type,
      channelName: integration.name,
      status: 'skipped',
    };
  }

  const effectivePolicy: NotifyPolicy = options?.overridePolicy ?? integration.notifyOn;
  if (!options?.forceSend && !shouldTriggerPolicy(effectivePolicy, runResult)) {
    return {
      integrationId: integration.id,
      channelType: integration.type,
      channelName: integration.name,
      status: 'skipped',
    };
  }

  const flags = options?.forceSend
    ? { on_failure: true, on_success: true }
    : policyFlags(effectivePolicy);

  try {
    switch (integration.type) {
      case 'slack': {
        const cfg: SlackConfig = {
          webhook_url: String(integration.config.webhook_url || ''),
          channel: integration.config.channel ? String(integration.config.channel) : undefined,
          mention_on_failure: Array.isArray(integration.config.mention_on_failure)
            ? integration.config.mention_on_failure.map(String)
            : undefined,
          ...flags,
        };
        const notifier = new SlackNotifier(cfg);
        await notifier.send(runResult, scenarioName, reportUrl);
        break;
      }

      case 'teams': {
        const cfg: TeamsConfig = {
          webhook_url: String(integration.config.webhook_url || ''),
          mention_on_failure: Array.isArray(integration.config.mention_on_failure)
            ? integration.config.mention_on_failure.map(String)
            : undefined,
          ...flags,
        };
        const notifier = new TeamsNotifier(cfg);
        await notifier.send(runResult, scenarioName, reportUrl);
        break;
      }

      case 'telegram': {
        const cfg: TelegramConfig = {
          bot_token: String(integration.config.bot_token || ''),
          chat_id: String(integration.config.chat_id || ''),
          message_thread_id:
            integration.config.message_thread_id !== undefined && integration.config.message_thread_id !== ''
              ? String(integration.config.message_thread_id)
              : undefined,
          api_base_url: integration.config.api_base_url ? String(integration.config.api_base_url) : undefined,
          ...flags,
        };
        const notifier = new TelegramNotifier(cfg);
        await notifier.send(runResult, scenarioName, reportUrl);
        break;
      }

      case 'email': {
        const toList = Array.isArray(integration.config.to)
          ? integration.config.to.map(String).filter(Boolean)
          : String(integration.config.to || '')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);
        const port = Number(integration.config.smtp_port ?? 587);
        const cfg: EmailConfig = {
          provider: integration.config.provider === 'cloudflare' ? 'cloudflare' : 'smtp',
          cf_account_id: integration.config.cf_account_id ? String(integration.config.cf_account_id) : undefined,
          cf_api_token: integration.config.cf_api_token ? String(integration.config.cf_api_token) : undefined,
          smtp_host: String(integration.config.smtp_host || ''),
          smtp_port: port,
          smtp_secure: parseBooleanFlag(integration.config.smtp_secure, port === 465),
          smtp_user: String(integration.config.smtp_user || ''),
          smtp_pass: String(integration.config.smtp_pass || ''),
          from: String(integration.config.from || integration.config.smtp_user || ''),
          to: toList,
          subject_prefix: String(integration.config.subject_prefix || '[Qualyx]'),
          ...flags,
        };
        const notifier = new EmailNotifier(cfg);
        await notifier.send(runResult, scenarioName, reportUrl);
        break;
      }

      case 'sms': {
        const toList = Array.isArray(integration.config.to)
          ? integration.config.to.map(String).filter(Boolean)
          : String(integration.config.to || '')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);
        const cfg: SmsConfig = {
          provider: integration.config.provider === 'webhook' ? 'webhook' : 'twilio',
          account_sid: integration.config.account_sid ? String(integration.config.account_sid) : undefined,
          auth_token: integration.config.auth_token ? String(integration.config.auth_token) : undefined,
          from: integration.config.from ? String(integration.config.from) : undefined,
          webhook_url: integration.config.webhook_url ? String(integration.config.webhook_url) : undefined,
          api_base_url: integration.config.api_base_url ? String(integration.config.api_base_url) : undefined,
          to: toList,
          ...flags,
        };
        const notifier = new SmsNotifier(cfg);
        await notifier.send(runResult, scenarioName, reportUrl);
        break;
      }

      case 'webhook': {
        const cfg: GenericWebhookConfig = {
          url: String(integration.config.url || ''),
          secret: integration.config.secret ? String(integration.config.secret) : undefined,
          ...flags,
        };
        const rawBody = JSON.stringify({
          event: 'qualyx.run.completed',
          scenario_name: scenarioName,
          run_id: runResult.runId,
          status: runResult.failed > 0 ? 'failed' : 'passed',
          passed: runResult.passed,
          failed: runResult.failed,
          skipped: runResult.skipped,
          total_tests: runResult.totalTests,
          duration_ms: runResult.duration,
          report_url: reportUrl ?? null,
          results: runResult.results,
        });
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'User-Agent': 'Qualyx-Notifier/1.0',
        };
        if (cfg.secret) {
          const sig = crypto.createHmac('sha256', cfg.secret).update(rawBody).digest('hex');
          headers['X-Qualyx-Signature'] = `sha256=${sig}`;
        }
        const res = await safeOutboundFetch(cfg.url, {
          method: 'POST',
          headers,
          body: rawBody,
        });
        if (!res.ok) {
          throw new Error(`Webhook failed: HTTP ${res.status}`);
        }
        break;
      }
    }

    return {
      integrationId: integration.id,
      channelType: integration.type,
      channelName: integration.name,
      status: 'sent',
    };
  } catch (err) {
    return {
      integrationId: integration.id,
      channelType: integration.type,
      channelName: integration.name,
      status: 'failed',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Dispatch a QA run report across multiple configured integrations in parallel.
 * Partial failures never block remaining channels.
 */
export async function dispatchAllStoredIntegrations(
  integrations: StoredIntegrationRecord[],
  runResult: RunResult,
  scenarioName: string,
  reportUrl?: string,
  options?: {
    overridePolicy?: NotifyPolicy;
    overridePolicyForIds?: Set<string>;
    forceSend?: boolean;
    ignoreEnabled?: boolean;
  },
): Promise<DispatchDeliveryOutcome[]> {
  return Promise.all(
    integrations.map((integration) => {
      const shouldOverride =
        options?.overridePolicy !== undefined &&
        (!options.overridePolicyForIds || options.overridePolicyForIds.has(integration.id));
      return dispatchStoredIntegration(integration, runResult, scenarioName, reportUrl, {
        overridePolicy: shouldOverride ? options.overridePolicy : undefined,
        forceSend: options?.forceSend,
        ignoreEnabled: options?.ignoreEnabled,
      });
    }),
  );
}

/**
 * Build a synthetic test RunResult and send a live verification ping to an integration.
 */
export async function sendTestIntegrationNotification(
  integration: StoredIntegrationRecord,
  reportUrl?: string,
): Promise<DispatchDeliveryOutcome> {
  if (integration.type === 'mailosaur') {
    const base = { integrationId: integration.id, channelType: integration.type, channelName: integration.name };
    try {
      await checkMailosaurServer({
        api_key: String(integration.config.api_key || ''),
        server_id: String(integration.config.server_id || ''),
      });
      return { ...base, status: 'sent' };
    } catch (err) {
      return { ...base, status: 'failed', error: err instanceof Error ? err.message : 'Mailosaur check failed' };
    }
  }
  const now = new Date().toISOString();
  const sampleRun: RunResult = {
    runId: 'test-ping-' + crypto.randomUUID().slice(0, 8),
    startedAt: now,
    completedAt: now,
    duration: 1420,
    totalTests: 2,
    passed: 2,
    failed: 0,
    skipped: 0,
    environment: 'verification',
    results: [
      {
        ruleId: 'connectivity-check',
        ruleName: 'Qualyx Integration Connectivity Check',
        appName: integration.name,
        status: 'passed',
        severity: 'medium',
        startedAt: now,
        completedAt: now,
        duration: 1420,
        steps: [{ step: 'Verify channel delivery pipeline', status: 'passed', timestamp: now, duration: 1420 }],
        validations: [{ validation: 'Channel accepted formatted QA report', passed: true }],
        retryCount: 0,
      },
    ],
  };

  return dispatchStoredIntegration(
    integration,
    sampleRun,
    `Test Notification (${integration.name})`,
    reportUrl,
    { forceSend: true, ignoreEnabled: true },
  );
}
