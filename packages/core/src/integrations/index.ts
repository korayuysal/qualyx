import type { QualyxConfig, RunResult } from '../types/index.js';
import { SlackNotifier, sendSlackNotification } from './slack.js';
import { EmailNotifier, sendEmailNotification } from './email.js';
import { TeamsNotifier, sendTeamsNotification } from './teams.js';
import { TelegramNotifier, sendTelegramNotification } from './telegram.js';
import { SmsNotifier, sendSmsNotification } from './sms.js';
import { MailosaurNotifier, sendMailosaurNotification } from './mailosaur.js';
import { processJiraIssues, type JiraIssueResult } from './jira.js';

export { SlackNotifier, sendSlackNotification } from './slack.js';
export { EmailNotifier, sendEmailNotification } from './email.js';
export { TeamsNotifier, sendTeamsNotification } from './teams.js';
export { TelegramNotifier, sendTelegramNotification } from './telegram.js';
export { SmsNotifier, sendSmsNotification } from './sms.js';
export {
  dispatchStoredIntegration,
  dispatchAllStoredIntegrations,
  sendTestIntegrationNotification,
  shouldTriggerPolicy,
} from './dispatcher.js';
export type {
  StoredIntegrationType,
  NotifyPolicy,
  StoredIntegrationRecord,
  DispatchDeliveryOutcome,
} from './dispatcher.js';
export {
  MailosaurNotifier,
  sendMailosaurNotification,
  buildMailosaurPromptHint,
} from './mailosaur.js';
export { JiraIntegration, processJiraIssues } from './jira.js';
export type { JiraIssueResult } from './jira.js';

export const NOTIFICATION_CHANNELS = [
  'slack',
  'email',
  'teams',
  'telegram',
  'sms',
  'mailosaur',
  'jira',
] as const;
export type NotificationChannel = typeof NOTIFICATION_CHANNELS[number];

type WebhookChannel = 'slack' | 'email' | 'teams' | 'telegram' | 'sms' | 'mailosaur';

export type NotificationChannelResult =
  | { channel: WebhookChannel; ok: true; skipped?: boolean }
  | { channel: WebhookChannel; ok: false; error: string }
  | { channel: 'jira'; ok: true; jiraIssues: JiraIssueResult[] }
  | { channel: 'jira'; ok: false; error: string };

export async function sendAllNotifications(
  runResult: RunResult,
  config: QualyxConfig,
  reportUrl?: string,
): Promise<NotificationChannelResult[]> {
  const webhookHandlers: Array<{
    channel: WebhookChannel;
    enabled: boolean;
    shouldSend: () => boolean;
    send: () => Promise<void>;
  }> = [
    {
      channel: 'slack',
      enabled: !!config.notifications?.slack,
      shouldSend: () =>
        config.notifications?.slack ? new SlackNotifier(config.notifications.slack).shouldNotify(runResult) : false,
      send: () => sendSlackNotification(runResult, config, reportUrl),
    },
    {
      channel: 'email',
      enabled: !!config.notifications?.email,
      shouldSend: () =>
        config.notifications?.email ? new EmailNotifier(config.notifications.email).shouldNotify(runResult) : false,
      send: () => sendEmailNotification(runResult, config, reportUrl),
    },
    {
      channel: 'teams',
      enabled: !!config.notifications?.teams,
      shouldSend: () =>
        config.notifications?.teams ? new TeamsNotifier(config.notifications.teams).shouldNotify(runResult) : false,
      send: () => sendTeamsNotification(runResult, config, reportUrl),
    },
    {
      channel: 'telegram',
      enabled: !!config.notifications?.telegram,
      shouldSend: () =>
        config.notifications?.telegram
          ? new TelegramNotifier(config.notifications.telegram).shouldNotify(runResult)
          : false,
      send: () => sendTelegramNotification(runResult, config, reportUrl),
    },
    {
      channel: 'sms',
      enabled: !!config.notifications?.sms,
      shouldSend: () =>
        config.notifications?.sms ? new SmsNotifier(config.notifications.sms).shouldNotify(runResult) : false,
      send: () => sendSmsNotification(runResult, config, reportUrl),
    },
    {
      channel: 'mailosaur',
      enabled: !!config.notifications?.mailosaur,
      shouldSend: () =>
        config.notifications?.mailosaur
          ? new MailosaurNotifier(config.notifications.mailosaur).shouldNotify(runResult)
          : false,
      send: () => sendMailosaurNotification(runResult, config, reportUrl),
    },
  ];

  const tasks: Array<Promise<NotificationChannelResult>> = [];

  for (const h of webhookHandlers) {
    if (!h.enabled) continue;
    if (!h.shouldSend()) {
      tasks.push(Promise.resolve({ channel: h.channel, ok: true, skipped: true }));
      continue;
    }
    tasks.push(
      h.send()
        .then<NotificationChannelResult>(() => ({ channel: h.channel, ok: true, skipped: false }))
        .catch((e) => ({ channel: h.channel, ok: false, error: toMessage(e) })),
    );
  }

  if (config.integrations?.jira) {
    tasks.push(
      processJiraIssues(runResult, config)
        .then<NotificationChannelResult>((jiraIssues) => ({
          channel: 'jira',
          ok: true,
          jiraIssues,
        }))
        .catch((e) => ({ channel: 'jira', ok: false, error: toMessage(e) })),
    );
  }

  return Promise.all(tasks);
}

function toMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
