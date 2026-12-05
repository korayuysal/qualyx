import { describe, it, expect } from 'vitest';
import {
  compileQaBriefToFlow,
  configFromFlow,
  parseNaturalSchedule,
  detectNotificationChannels,
  detectNotifyPolicy,
  extractUrlFromBrief,
} from '../../flow-compiler.js';

describe('AI / Human QA Flow Compiler', () => {
  describe('parseNaturalSchedule', () => {
    it.each([
      ['every 15 minutes', '*/15 * * * *'],
      ['every 5 mins', '*/5 * * * *'],
      ['every 60 minutes', '0 * * * *'],
      ['every hour', '0 * * * *'],
      ['hourly', '0 * * * *'],
      ['every 4 hours', '0 */4 * * *'],
      ['every 24 hours', '0 0 * * *'],
      ['every weekday at 9am', '0 9 * * 1-5'],
      ['weekdays at 8:30am', '30 8 * * 1-5'],
      ['daily at 14:15', '15 14 * * *'],
      ['every day at 6pm', '0 18 * * *'],
      ['every day at midnight', '0 0 * * *'],
      ['nightly', '0 2 * * *'],
      ['every Monday at 10am', '0 10 * * 1'],
      ['every Friday at 5:30 pm', '30 17 * * 5'],
      ['twice daily', '0 9,18 * * *'],
      ['0 7 * * 1-5', '0 7 * * 1-5'],
    ])('parses "%s" -> "%s"', (phrase, expectedCron) => {
      const parsed = parseNaturalSchedule(phrase);
      expect(parsed).not.toBeNull();
      expect(parsed?.cronExpression).toBe(expectedCron);
    });

    it('rejects unrepresentable cron intervals and non-time numbers', () => {
      expect(parseNaturalSchedule('every 90 minutes')).toBeNull();
      expect(parseNaturalSchedule('every 45 minutes')).toBeNull();
      expect(parseNaturalSchedule('every 5 hours')).toBeNull();
      expect(parseNaturalSchedule('Test https://shop.com and check at 5 items in cart')).toBeNull();
    });
  });

  describe('extractUrlFromBrief', () => {
    it('extracts http(s) URLs and ignores email addresses', () => {
      expect(extractUrlFromBrief('Test https://app.example.com/login.')).toBe('https://app.example.com/login');
      expect(extractUrlFromBrief('Sign in as qa@acme.io and check dashboard')).toBeNull();
    });
  });

  describe('detectNotificationChannels & policy', () => {
    it('detects all five primary notification channels when mentioned in notification context', () => {
      const channels = detectNotificationChannels(
        'Alert us on Slack, Microsoft Teams, Telegram, email, and SMS when broken',
      );
      expect(channels).toEqual(expect.arrayContaining(['slack', 'teams', 'telegram', 'email', 'sms']));
    });

    it('does NOT misclassify form/UI words like "enter email" or "teams page" as notification channels', () => {
      expect(
        detectNotificationChannels('Open https://app.example.com, enter email and password, then open the teams page'),
      ).toEqual([]);
    });

    it('detects always vs failure vs success policy accurately, handling negations', () => {
      expect(detectNotifyPolicy('send a daily report to Slack every run')).toBe('always');
      expect(detectNotifyPolicy('alert Telegram if anything fails')).toBe('failure');
      expect(detectNotifyPolicy('Alert Slack if it fails, not when it passes')).toBe('failure');
      expect(detectNotifyPolicy('Notify Slack only on success')).toBe('success');
      expect(detectNotifyPolicy('Notify Slack when it passes')).toBe('success');
    });
  });

  describe('compileQaBriefToFlow', () => {
    it('compiles a single plain-English sentence into URL, steps, validations, schedule, and channels', () => {
      const flow = compileQaBriefToFlow({
        brief:
          'Test https://shop.acme.com every weekday at 9am: add the Pro plan to cart, complete checkout, verify the receipt total matches and zero console errors appear, and alert Slack and Telegram if anything fails.',
      });

      expect(flow.url).toBe('https://shop.acme.com');
      expect(flow.severity).toBe('critical');
      expect(flow.steps.length).toBeGreaterThanOrEqual(2);
      expect(flow.validations.length).toBeGreaterThanOrEqual(1);
      expect(flow.schedule?.cronExpression).toBe('0 9 * * 1-5');
      expect(flow.notificationChannels).toEqual(expect.arrayContaining(['slack', 'telegram']));
      expect(flow.notifyOn).toBe('failure');
    });

    it('does NOT drop form submission steps containing validation clauses', () => {
      const flow = compileQaBriefToFlow({
        brief: 'Open https://acme.com/contact, send the contact form and verify it does not fail.',
      });
      const allText = [...flow.steps, ...flow.validations].join(' ').toLowerCase();
      expect(allText).toContain('contact form');
    });

    it('synthesizes executable QualyxConfig, enforces http(s) URLs, and preserves custom prompt edits', () => {
      const cfg = configFromFlow({
        scenarioId: 'sc-123',
        name: 'Login Flow',
        url: 'https://app.example.com',
        prompt: 'Verify SSO button appears above password input',
        severity: 'critical',
        steps: ['Open https://app.example.com/login'],
        validations: ['SSO button is visible'],
      });

      expect(cfg.apps[0].url).toBe('https://app.example.com');
      expect(cfg.apps[0].screenshots?.on_failure).toBe(true);
      expect(cfg.apps[0].screenshots?.on_success).toBe(true);
      expect(cfg.apps[0].rules[0].steps[0]).toContain('Verify SSO button appears above password input');

      expect(() =>
        configFromFlow({
          scenarioId: 'sc-bad',
          name: 'Bad',
          url: 'file:///proc/self/environ',
          prompt: 'read secrets',
        }),
      ).toThrow();
    });
  });
});
