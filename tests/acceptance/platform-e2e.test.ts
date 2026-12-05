import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compileQaBriefToFlow,
  configFromFlow,
  Executor,
  generateHtmlReport,
  encryptSecret,
  decryptSecret,
  buildIntegrationPreview,
  dispatchAllStoredIntegrations,
  sendTestIntegrationNotification,
  type StoredIntegrationRecord,
  type RunResult,
} from '../../packages/core/dist/index.js';

interface CapturedRequest {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

describe('E2E Acceptance: Full Qualyx QA Platform Flow (Brief -> Execute -> Report -> All Channels)', () => {
  let server: http.Server;
  let baseUrl = '';
  const received: CapturedRequest[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        received.push({ path: req.url || '/', headers: req.headers, body });

        if (req.url === '/fail-channel') {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('Simulated downstream outage');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('compiles a plain-English QA brief, runs dry-run execution, generates HTML report, and delivers signed multi-channel notifications', async () => {
    // 1. Plain-English human / AI agent brief
    const flow = compileQaBriefToFlow({
      brief:
        'Test https://checkout.acme.test every weekday at 9am: open the pricing page, select the Pro plan, verify checkout total is visible with zero console errors, and alert Slack, Teams, Telegram, SMS, and Webhook on failure.',
    });

    expect(flow.url).toBe('https://checkout.acme.test');
    expect(flow.severity).toBe('critical');
    expect(flow.schedule?.cronExpression).toBe('0 9 * * 1-5');
    expect(flow.notificationChannels).toEqual(
      expect.arrayContaining(['slack', 'teams', 'telegram', 'sms', 'webhook']),
    );

    // 2. Synthesize executable QualyxConfig & run dry-run Executor
    const config = configFromFlow({
      scenarioId: 'e2e-checkout-flow',
      name: flow.name,
      url: flow.url!,
      prompt: flow.prompt,
      severity: flow.severity,
      steps: flow.steps,
      validations: flow.validations,
    });

    const executor = new Executor(config, { dryRun: true });
    const dryRunResult = await executor.run();
    expect(dryRunResult.totalTests).toBe(1);
    expect(dryRunResult.skipped).toBe(1);

    // 3. Generate standalone HTML report on disk & verify contents
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qualyx-e2e-'));
    const failedRun: RunResult = {
      ...dryRunResult,
      passed: 0,
      failed: 1,
      results: [
        {
          ...dryRunResult.results[0],
          status: 'failed',
          error: 'Checkout total badge was missing on mobile viewport',
        },
      ],
    };
    const reportPath = generateHtmlReport(failedRun, config, {
      outputDir: tmpDir,
      verbose: false,
    });
    expect(fs.existsSync(reportPath)).toBe(true);
    const html = fs.readFileSync(reportPath, 'utf8');
    expect(html).toContain(flow.name);
    expect(html).toContain('Checkout total badge was missing on mobile viewport');
    fs.rmSync(tmpDir, { recursive: true, force: true });

    // 4. Encrypt & store integrations across Slack, Teams, Telegram, Twilio SMS, SMS Webhook, Signed Webhook + 1 failing channel
    const webhookSecret = 'whsec_e2e_verify_hmac';
    const rawChannels = [
      {
        id: 'ch-slack',
        type: 'slack' as const,
        name: '#qa-alerts',
        config: { webhook_url: `${baseUrl}/slack` },
      },
      {
        id: 'ch-teams',
        type: 'teams' as const,
        name: 'Engineering Teams',
        config: { webhook_url: `${baseUrl}/teams` },
      },
      {
        id: 'ch-telegram',
        type: 'telegram' as const,
        name: 'Founder Telegram',
        config: { bot_token: 'BOT123', chat_id: '-100777', api_base_url: `${baseUrl}/telegram` },
      },
      {
        id: 'ch-sms-twilio',
        type: 'sms' as const,
        name: 'On-Call Twilio SMS',
        config: {
          provider: 'twilio',
          account_sid: 'AC123',
          auth_token: 'SECRET_TWILIO',
          from: '+15550001111',
          to: ['+420777123456'],
          api_base_url: `${baseUrl}/twilio`,
        },
      },
      {
        id: 'ch-sms-hook',
        type: 'sms' as const,
        name: 'Custom SMS Gateway',
        config: {
          provider: 'webhook',
          webhook_url: `${baseUrl}/sms-webhook`,
          auth_token: 'SMS_BEARER',
          to: ['+420777123456'],
        },
      },
      {
        id: 'ch-webhook',
        type: 'webhook' as const,
        name: 'Workspace OS Callback',
        config: { url: `${baseUrl}/signed-webhook`, secret: webhookSecret },
      },
      {
        id: 'ch-broken',
        type: 'slack' as const,
        name: 'Simulated Broken Channel',
        config: { webhook_url: `${baseUrl}/fail-channel` },
      },
    ];

    const storedRecords: StoredIntegrationRecord[] = rawChannels.map((ch) => {
      const enc = encryptSecret(JSON.stringify(ch.config));
      const preview = buildIntegrationPreview(ch.type, ch.config);
      expect(JSON.stringify(preview)).not.toContain('SECRET_TWILIO');
      expect(JSON.stringify(preview)).not.toContain('BOT123');
      return {
        id: ch.id,
        type: ch.type,
        name: ch.name,
        enabled: true,
        notifyOn: 'failure',
        config: JSON.parse(decryptSecret(enc)),
      };
    });

    // 5. Dispatch across ALL channels simultaneously & assert resilience
    received.length = 0;
    const reportUrl = `https://qualyx.korayuysal.com/runs/${failedRun.runId}`;
    const outcomes = await dispatchAllStoredIntegrations(storedRecords, failedRun, flow.name, reportUrl);

    const byId = new Map(outcomes.map((o) => [o.integrationId, o]));
    expect(byId.get('ch-slack')?.status).toBe('sent');
    expect(byId.get('ch-teams')?.status).toBe('sent');
    expect(byId.get('ch-telegram')?.status).toBe('sent');
    expect(byId.get('ch-sms-twilio')?.status).toBe('sent');
    expect(byId.get('ch-sms-hook')?.status).toBe('sent');
    expect(byId.get('ch-webhook')?.status).toBe('sent');
    // Partial failure isolated!
    expect(byId.get('ch-broken')?.status).toBe('failed');
    expect(byId.get('ch-broken')?.error).toContain('500');

    // 6. Verify exact payloads received by each channel sink
    const slackReq = received.find((r) => r.path === '/slack');
    expect(slackReq?.body).toContain('Qualyx Test Run FAILED');
    expect(slackReq?.body).toContain(reportUrl);

    const teamsReq = received.find((r) => r.path === '/teams');
    expect(teamsReq?.body).toContain('AdaptiveCard');
    expect(teamsReq?.body).toContain('FAILED');

    const tgReq = received.find((r) => r.path === '/telegram/botBOT123/sendMessage');
    expect(tgReq?.body).toContain('Qualyx QA Run FAILED');
    expect(tgReq?.body).toContain(reportUrl);

    const twilioReq = received.find((r) => r.path === '/twilio/2010-04-01/Accounts/AC123/Messages.json');
    expect(twilioReq?.headers.authorization).toBe(
      'Basic ' + Buffer.from('AC123:SECRET_TWILIO').toString('base64'),
    );
    expect(twilioReq?.body).toContain('To=%2B420777123456');

    const smsHookReq = received.find((r) => r.path === '/sms-webhook');
    expect(smsHookReq?.headers.authorization).toBe('Bearer SMS_BEARER');
    expect(JSON.parse(smsHookReq!.body).status).toBe('failed');

    const signedHookReq = received.find((r) => r.path === '/signed-webhook');
    const expectedSig =
      'sha256=' + crypto.createHmac('sha256', webhookSecret).update(signedHookReq!.body).digest('hex');
    expect(signedHookReq?.headers['x-qualyx-signature']).toBe(expectedSig);

    // 7. Verify live "Send Test Notification" ping works
    const pingOutcome = await sendTestIntegrationNotification(storedRecords[2], 'https://qualyx.korayuysal.com/integrations');
    expect(pingOutcome.status).toBe('sent');
  });
});
