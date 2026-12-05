import { createTransport } from 'nodemailer';
import { assertSafeSmtpHost } from '../url-guard.js';

export type EmailProvider = 'smtp' | 'cloudflare';

export interface EmailTransportConfig {
  provider?: EmailProvider;
  smtp_host?: string;
  smtp_port?: number;
  smtp_secure?: boolean;
  smtp_user?: string;
  smtp_pass?: string;
  cf_account_id?: string;
  cf_api_token?: string;
}

export interface OutgoingEmail {
  from: string;
  to: string | string[];
  subject: string;
  text: string;
  html: string;
}

export type EmailSender = (mail: OutgoingEmail) => Promise<void>;

const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4';
const CLOUDFLARE_ACCOUNT_ID = /^[0-9a-f]{32}$/i;

export function isValidCloudflareAccountId(value: unknown): value is string {
  return typeof value === 'string' && CLOUDFLARE_ACCOUNT_ID.test(value);
}

export class CloudflareEmailError extends Error {
  constructor(message: string, readonly status: number, readonly code?: number) {
    super(message);
    this.name = 'CloudflareEmailError';
  }
}

interface CloudflareResponse {
  success?: boolean;
  errors?: { code?: number; message?: string }[];
  result?: { delivered?: string[]; queued?: string[]; permanent_bounces?: string[] } | null;
}

/** Builds a sender for the configured provider. Cloudflare uses its Email Sending REST API. */
export function createEmailSender(config: EmailTransportConfig): EmailSender {
  if (config.provider === 'cloudflare') {
    const accountId = config.cf_account_id ?? '';
    const token = config.cf_api_token ?? '';
    return async (mail) => {
      // The account ID goes into the URL path, so it must be exactly an ID.
      if (!isValidCloudflareAccountId(accountId)) {
        throw new CloudflareEmailError('Cloudflare account ID must be 32 hex characters', 0);
      }
      if (!token) throw new CloudflareEmailError('Cloudflare API token is missing', 0);

      const res = await fetch(`${CLOUDFLARE_API_BASE}/accounts/${accountId}/email/sending/send`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: mail.from,
          to: Array.isArray(mail.to) ? mail.to : [mail.to],
          subject: mail.subject,
          text: mail.text,
          html: mail.html,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const parsed: unknown = await res.json().catch(() => null);
      const body: CloudflareResponse = parsed && typeof parsed === 'object' ? parsed : {};
      if (!res.ok || body.success !== true) {
        const first = body.errors?.[0];
        throw new CloudflareEmailError(
          `Cloudflare Email Sending failed (${res.status}${first?.code ? `/${first.code}` : ''}): ${first?.message ?? 'unknown error'}`,
          res.status,
          first?.code,
        );
      }
      // A 200 can still mean nothing went out: every recipient bounced permanently.
      const result = body.result;
      if (result && !result.delivered?.length && !result.queued?.length && result.permanent_bounces?.length) {
        throw new CloudflareEmailError(
          `Cloudflare Email Sending: every recipient bounced (${result.permanent_bounces.join(', ')})`,
          res.status,
        );
      }
    };
  }

  const host = config.smtp_host ?? '';
  const port = config.smtp_port ?? 587;
  const transporter = createTransport({
    host,
    port,
    secure: config.smtp_secure ?? port === 465,
    auth: config.smtp_user ? { user: config.smtp_user, pass: config.smtp_pass ?? '' } : undefined,
  });
  return async (mail) => {
    await assertSafeSmtpHost(host);
    await transporter.sendMail({ ...mail, to: Array.isArray(mail.to) ? mail.to.join(', ') : mail.to });
  };
}
