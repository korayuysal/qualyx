import { describe, it, expect } from 'vitest';
import {
  compileQaBriefToFlow,
  configFromFlow,
  parseNaturalSchedule,
  detectNotificationChannels,
  detectNotifyPolicy,
} from '../../flow-compiler.js';

describe('AI / Human QA Flow Compiler', () => {
  describe('parseNaturalSchedule', () => {
    it.each([
      ['every 15 minutes', '*/15 * * * *'],
      ['every 5 mins', '*/5 * * * *'],
      ['every hour', '0 * * * *'],
      ['hourly', '0 * * * *'],
      ['every 4 hours', '0 */4 * * *'],
      ['every weekday at 9am', '0 9 * * 1-5'],
      ['weekdays at 8:30am', '30 8 * * 1-5'],
      ['daily at 14:15', '15 14 * * *'],
      ['every day at 6pm', '0 18 * * *'],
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
  });

  describe('detectNotificationChannels & policy', () => {
    it('detects all five primary notification channels from plain text', () => {
      const channels = detectNotificationChannels(
        'Alert us on Slack, Microsoft Teams, Telegram, email, and SMS when broken',
      );
      expect(channels).toEqual(expect.arrayContaining(['slack', 'teams', 'telegram', 'email', 'sms']));
    });

    it('detects always vs failure notification policy', () => {
      expect(detectNotifyPolicy('send a daily report to Slack every run')).toBe('always');
      expect(detectNotifyPolicy('alert Telegram if anything fails')).toBe('failure');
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

    it('synthesizes executable QualyxConfig with screenshots enabled via configFromFlow', () => {
      const flow = compileQaBriefToFlow({
        brief: 'Open https://app.example.com, click Sign In, verify login form appears.',
      });
      const cfg = configFromFlow({
        scenarioId: 'sc-123',
        name: flow.name,
        url: flow.url!,
        prompt: flow.prompt,
        severity: flow.severity,
        steps: flow.steps,
        validations: flow.validations,
      });

      expect(cfg.apps[0].url).toBe('https://app.example.com');
      expect(cfg.apps[0].screenshots?.on_failure).toBe(true);
      expect(cfg.apps[0].screenshots?.on_success).toBe(true);
      expect(cfg.apps[0].rules[0].steps.length).toBe(flow.steps.length);
      expect(cfg.apps[0].rules[0].validations?.length).toBe(flow.validations.length);
    });
  });
});
