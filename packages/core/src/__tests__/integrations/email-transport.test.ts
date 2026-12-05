import { describe, it, expect, vi, afterEach } from 'vitest';
import { createEmailSender, CloudflareEmailError, isValidCloudflareAccountId } from '../../integrations/email-transport.js';
import { EmailConfigSchema } from '../../types/index.js';

const smtpSend = vi.fn().mockResolvedValue({ messageId: 'id' });
vi.mock('nodemailer', () => ({
  createTransport: vi.fn(() => ({ sendMail: smtpSend })),
}));

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const MAIL = { from: 'Qualyx <qa@example.com>', to: ['a@example.com', 'b@example.com'], subject: 's', text: 't', html: '<p>h</p>' };

function mockFetch(status: number, body: unknown) {
  const fn = vi.fn().mockImplementation(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
  smtpSend.mockClear();
});

describe('Cloudflare email sender', () => {
  it('posts the message to the Email Sending API with the token', async () => {
    const fetchMock = mockFetch(200, { success: true, errors: [], result: { message_id: 'm1' } });
    await createEmailSender({ provider: 'cloudflare', cf_account_id: ACCOUNT, cf_api_token: 'tok' })(MAIL);

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/email/sending/send`);
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body)).toEqual({
      from: 'Qualyx <qa@example.com>', to: ['a@example.com', 'b@example.com'], subject: 's', text: 't', html: '<p>h</p>',
    });
  });

  it('wraps a single recipient in an array', async () => {
    const fetchMock = mockFetch(200, { success: true });
    await createEmailSender({ provider: 'cloudflare', cf_account_id: ACCOUNT, cf_api_token: 'tok' })({ ...MAIL, to: 'a@example.com' });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).to).toEqual(['a@example.com']);
  });

  it('throws with Cloudflare\'s error code when sending is refused', async () => {
    mockFetch(403, {
      success: false,
      errors: [{ code: 10208, message: 'Account plan allows only verified destination addresses' }],
    });
    const send = createEmailSender({ provider: 'cloudflare', cf_account_id: ACCOUNT, cf_api_token: 'tok' });
    await expect(send(MAIL)).rejects.toMatchObject({ name: 'CloudflareEmailError', status: 403, code: 10208 });
    await expect(send(MAIL)).rejects.toThrow(/verified destination addresses/);
  });

  it('throws when a 200 response does not report success', async () => {
    mockFetch(200, { success: false, errors: [] });
    const send = createEmailSender({ provider: 'cloudflare', cf_account_id: ACCOUNT, cf_api_token: 'tok' });
    await expect(send(MAIL)).rejects.toBeInstanceOf(CloudflareEmailError);
  });

  it('throws when Cloudflare reports success but every recipient bounced', async () => {
    mockFetch(200, { success: true, result: { delivered: [], queued: [], permanent_bounces: ['a@example.com'] } });
    const send = createEmailSender({ provider: 'cloudflare', cf_account_id: ACCOUNT, cf_api_token: 'tok' });
    await expect(send(MAIL)).rejects.toThrow(/bounced \(a@example.com\)/);
  });

  it('accepts a partial bounce as long as something was delivered or queued', async () => {
    mockFetch(200, { success: true, result: { delivered: [], queued: ['b@example.com'], permanent_bounces: ['a@example.com'] } });
    const send = createEmailSender({ provider: 'cloudflare', cf_account_id: ACCOUNT, cf_api_token: 'tok' });
    await expect(send(MAIL)).resolves.toBeUndefined();
  });

  it('turns a JSON null body into a CloudflareEmailError', async () => {
    mockFetch(502, null);
    const send = createEmailSender({ provider: 'cloudflare', cf_account_id: ACCOUNT, cf_api_token: 'tok' });
    await expect(send(MAIL)).rejects.toBeInstanceOf(CloudflareEmailError);
  });

  it('refuses a malformed account ID or missing token without calling the API', async () => {
    const fetchMock = mockFetch(200, { success: true });
    await expect(createEmailSender({ provider: 'cloudflare', cf_account_id: '../zones/x', cf_api_token: 'tok' })(MAIL))
      .rejects.toThrow(/32 hex/);
    await expect(createEmailSender({ provider: 'cloudflare', cf_account_id: ACCOUNT })(MAIL))
      .rejects.toThrow(/token/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('validates account IDs', () => {
    expect(isValidCloudflareAccountId(ACCOUNT)).toBe(true);
    expect(isValidCloudflareAccountId('abc')).toBe(false);
    expect(isValidCloudflareAccountId(undefined)).toBe(false);
  });
});

describe('SMTP email sender', () => {
  it('sends through nodemailer with recipients joined', async () => {
    await createEmailSender({ provider: 'smtp', smtp_host: 'smtp.example.com', smtp_user: 'u', smtp_pass: 'p' })(MAIL);
    expect(smtpSend).toHaveBeenCalledWith({ ...MAIL, to: 'a@example.com, b@example.com' });
  });

  it('is the default provider', async () => {
    const fetchMock = mockFetch(200, { success: true });
    await createEmailSender({ smtp_host: 'smtp.example.com' })(MAIL);
    expect(smtpSend).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('EmailConfigSchema providers', () => {
  const base = { from: 'qa@example.com', to: ['team@example.com'] };

  it('keeps SMTP as the default and requires its fields', () => {
    expect(EmailConfigSchema.safeParse({ ...base, smtp_host: 'h', smtp_user: 'u', smtp_pass: 'p' }).success).toBe(true);
    const missing = EmailConfigSchema.safeParse({ ...base, smtp_host: 'h' });
    expect(missing.success).toBe(false);
  });

  it('accepts Cloudflare with an account ID and token, without SMTP fields', () => {
    const ok = EmailConfigSchema.safeParse({ ...base, provider: 'cloudflare', cf_account_id: ACCOUNT, cf_api_token: 't' });
    expect(ok.success).toBe(true);
    expect(EmailConfigSchema.safeParse({ ...base, provider: 'cloudflare', cf_account_id: ACCOUNT }).success).toBe(false);
    expect(EmailConfigSchema.safeParse({ ...base, provider: 'cloudflare', cf_account_id: 'bad', cf_api_token: 't' }).success).toBe(false);
  });
});
