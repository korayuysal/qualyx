export function validateChannelConfig(
  type: string,
  config: Record<string, unknown>,
): string | null {
  switch (type) {
    case 'slack':
      if (!config.webhook_url || typeof config.webhook_url !== 'string' || !/^https?:\/\//i.test(config.webhook_url)) {
        return 'Slack requires a valid webhook_url (https://hooks.slack.com/...)';
      }
      return null;
    case 'teams':
      if (!config.webhook_url || typeof config.webhook_url !== 'string' || !/^https?:\/\//i.test(config.webhook_url)) {
        return 'Microsoft Teams requires a valid webhook_url';
      }
      return null;
    case 'telegram':
      if (!config.bot_token || typeof config.bot_token !== 'string') {
        return 'Telegram requires bot_token';
      }
      if (!config.chat_id || String(config.chat_id).trim().length === 0) {
        return 'Telegram requires chat_id';
      }
      return null;
    case 'email': {
      const toList = Array.isArray(config.to)
        ? config.to.filter(Boolean)
        : String(config.to || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (!config.smtp_host || !config.smtp_user || !config.smtp_pass || !config.from) {
        return 'Email requires smtp_host, smtp_user, smtp_pass, and from address';
      }
      if (toList.length === 0) {
        return 'Email requires at least one recipient in "to"';
      }
      return null;
    }
    case 'sms': {
      const toList = Array.isArray(config.to)
        ? config.to.filter(Boolean)
        : String(config.to || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (toList.length === 0) {
        return 'SMS requires at least one phone number in "to"';
      }
      const provider = config.provider === 'webhook' ? 'webhook' : 'twilio';
      if (provider === 'webhook') {
        if (!config.webhook_url || typeof config.webhook_url !== 'string' || !/^https?:\/\//i.test(config.webhook_url)) {
          return 'SMS webhook provider requires a valid webhook_url';
        }
      } else {
        if (!config.account_sid || !config.auth_token || !config.from) {
          return 'Twilio SMS requires account_sid, auth_token, and from number';
        }
      }
      return null;
    }
    case 'webhook':
      if (!config.url || typeof config.url !== 'string' || !/^https?:\/\//i.test(config.url)) {
        return 'Webhook requires a valid url';
      }
      return null;
    default:
      return 'Unsupported integration type';
  }
}

export function normalizeChannelConfig(
  type: string,
  config: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...config };
  if (type === 'email' || type === 'sms') {
    if (typeof out.to === 'string') {
      out.to = out.to.split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  if (type === 'slack' || type === 'teams') {
    if (typeof out.mention_on_failure === 'string') {
      out.mention_on_failure = out.mention_on_failure
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  if (type === 'email') {
    out.smtp_port = Number(out.smtp_port ?? 587);
    out.smtp_secure = Boolean(out.smtp_secure ?? Number(out.smtp_port) === 465);
  }
  return out;
}
