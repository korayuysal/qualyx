import {
  assertSafeOutboundUrl,
  assertSafeSmtpHost,
  isValidCloudflareAccountId,
  validateChannelHostAllowlist,
} from '@qualyx/core';

function parseBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  return fallback;
}

function splitList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * Explicitly whitelist ONLY permitted fields per integration channel type.
 * Drops unknown or test-only keys such as `api_base_url`.
 */
export function normalizeChannelConfig(
  type: string,
  raw: Record<string, unknown>,
): Record<string, unknown> {
  switch (type) {
    case 'slack':
      return {
        webhook_url: typeof raw.webhook_url === 'string' ? raw.webhook_url.trim() : '',
        ...(typeof raw.channel === 'string' && raw.channel.trim() ? { channel: raw.channel.trim() } : {}),
        ...(splitList(raw.mention_on_failure).length > 0
          ? { mention_on_failure: splitList(raw.mention_on_failure) }
          : {}),
      };

    case 'teams':
      return {
        webhook_url: typeof raw.webhook_url === 'string' ? raw.webhook_url.trim() : '',
        ...(splitList(raw.mention_on_failure).length > 0
          ? { mention_on_failure: splitList(raw.mention_on_failure) }
          : {}),
      };

    case 'telegram':
      return {
        bot_token: typeof raw.bot_token === 'string' ? raw.bot_token.trim() : '',
        chat_id: raw.chat_id !== undefined && raw.chat_id !== null ? String(raw.chat_id).trim() : '',
        ...(raw.message_thread_id !== undefined && String(raw.message_thread_id).trim() !== ''
          ? { message_thread_id: String(raw.message_thread_id).trim() }
          : {}),
      };

    case 'email': {
      const port = Number(raw.smtp_port ?? 587);
      const common = {
        from: typeof raw.from === 'string' ? raw.from.trim() : '',
        to: splitList(raw.to),
        subject_prefix:
          typeof raw.subject_prefix === 'string' && raw.subject_prefix.trim()
            ? raw.subject_prefix.trim()
            : '[Qualyx]',
      };
      if (raw.provider === 'cloudflare') {
        return {
          provider: 'cloudflare',
          cf_account_id: typeof raw.cf_account_id === 'string' ? raw.cf_account_id.trim() : '',
          cf_api_token: typeof raw.cf_api_token === 'string' ? raw.cf_api_token.trim() : '',
          ...common,
        };
      }
      return {
        provider: 'smtp',
        smtp_host: typeof raw.smtp_host === 'string' ? raw.smtp_host.trim() : '',
        smtp_port: Number.isFinite(port) && port > 0 && port <= 65535 ? port : 587,
        smtp_secure: parseBool(raw.smtp_secure, port === 465),
        smtp_user: typeof raw.smtp_user === 'string' ? raw.smtp_user.trim() : '',
        smtp_pass: typeof raw.smtp_pass === 'string' ? raw.smtp_pass : '',
        ...common,
      };
    }

    case 'sms': {
      const provider = raw.provider === 'webhook' ? 'webhook' : 'twilio';
      if (provider === 'webhook') {
        return {
          provider: 'webhook',
          webhook_url: typeof raw.webhook_url === 'string' ? raw.webhook_url.trim() : '',
          ...(typeof raw.auth_token === 'string' && raw.auth_token ? { auth_token: raw.auth_token } : {}),
          ...(typeof raw.from === 'string' && raw.from.trim() ? { from: raw.from.trim() } : {}),
          to: splitList(raw.to),
        };
      }
      return {
        provider: 'twilio',
        account_sid: typeof raw.account_sid === 'string' ? raw.account_sid.trim() : '',
        auth_token: typeof raw.auth_token === 'string' ? raw.auth_token : '',
        from: typeof raw.from === 'string' ? raw.from.trim() : '',
        to: splitList(raw.to),
      };
    }

    case 'webhook':
      return {
        url: typeof raw.url === 'string' ? raw.url.trim() : '',
        ...(typeof raw.secret === 'string' && raw.secret ? { secret: raw.secret } : {}),
      };

    case 'mailosaur':
      return {
        api_key: typeof raw.api_key === 'string' ? raw.api_key.trim() : '',
        server_id: typeof raw.server_id === 'string' ? raw.server_id.trim() : '',
      };

    default:
      return {};
  }
}

/**
 * Validate channel config fields + strict host allow-lists & SSRF defense.
 */
export async function validateChannelConfig(
  type: string,
  config: Record<string, unknown>,
): Promise<string | null> {
  switch (type) {
    case 'slack': {
      const url = String(config.webhook_url || '');
      if (!url) return 'Slack requires a valid webhook_url (https://hooks.slack.com/...)';
      return validateChannelHostAllowlist('slack', url);
    }

    case 'teams': {
      const url = String(config.webhook_url || '');
      if (!url) return 'Microsoft Teams requires a valid webhook_url';
      return validateChannelHostAllowlist('teams', url);
    }

    case 'telegram':
      if (!config.bot_token || typeof config.bot_token !== 'string') {
        return 'Telegram requires bot_token';
      }
      if (!config.chat_id || String(config.chat_id).trim().length === 0) {
        return 'Telegram requires chat_id';
      }
      return null;

    case 'email': {
      const toList = splitList(config.to);
      if (config.provider === 'cloudflare') {
        if (!isValidCloudflareAccountId(config.cf_account_id)) {
          return 'Cloudflare account ID must be 32 hex characters';
        }
        if (!config.cf_api_token || !config.from) {
          return 'Cloudflare email requires an API token and from address';
        }
        if (toList.length === 0) {
          return 'Email requires at least one recipient in "to"';
        }
        return null;
      }
      if (!config.smtp_host || !config.smtp_user || !config.smtp_pass || !config.from) {
        return 'Email requires smtp_host, smtp_user, smtp_pass, and from address';
      }
      if (toList.length === 0) {
        return 'Email requires at least one recipient in "to"';
      }
      try {
        await assertSafeSmtpHost(String(config.smtp_host));
      } catch (err) {
        return err instanceof Error ? err.message : 'Invalid SMTP host';
      }
      return null;
    }

    case 'sms': {
      const toList = splitList(config.to);
      if (toList.length === 0) {
        return 'SMS requires at least one phone number in "to"';
      }
      if (config.provider === 'webhook') {
        const url = String(config.webhook_url || '');
        if (!url) return 'SMS webhook provider requires a valid https:// webhook_url';
        try {
          await assertSafeOutboundUrl(url, { requireHttps: true, allowPrivateInTest: true });
        } catch (err) {
          return err instanceof Error ? err.message : 'Invalid SMS webhook URL';
        }
      } else if (!config.account_sid || !config.auth_token || !config.from) {
        return 'Twilio SMS requires account_sid, auth_token, and from number';
      }
      return null;
    }

    case 'webhook': {
      const url = String(config.url || '');
      if (!url) return 'Webhook requires a valid https:// url';
      try {
        await assertSafeOutboundUrl(url, { requireHttps: true, allowPrivateInTest: true });
      } catch (err) {
        return err instanceof Error ? err.message : 'Invalid webhook URL';
      }
      return null;
    }

    case 'mailosaur':
      if (!config.api_key) return 'Mailosaur requires an API key';
      if (!/^[a-z0-9]{4,32}$/i.test(String(config.server_id || ''))) {
        return 'Mailosaur requires a server ID (letters and digits, from the server settings)';
      }
      return null;

    default:
      return 'Unsupported integration type';
  }
}
