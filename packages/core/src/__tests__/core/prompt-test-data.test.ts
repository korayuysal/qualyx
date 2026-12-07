import { describe, it, expect } from 'vitest';
import { buildExecutionPrompt } from '../../prompt-builder.js';
import { generateTestData } from '../../test-data.js';
import type { App, Rule } from '../../types/index.js';

const rule: Rule = { id: 'checkout', name: 'Checkout', severity: 'high', steps: ['Buy a ticket'] };
const app = (payment_test_mode?: boolean): App => ({
  name: 'Shop',
  url: 'https://shop.example.com',
  rules: [rule],
  ...(payment_test_mode === undefined ? {} : { payment_test_mode }),
});
const testData = generateTestData({ seed: 's', refDate: new Date('2026-12-06T10:00:00Z'), adults: 1, children: 1 });

describe('execution prompt: test data', () => {
  it('lists the generated people when test data is on', () => {
    const prompt = buildExecutionPrompt({ app: app(), rule, credentials: {}, testData });

    expect(prompt).toContain('## Test Data');
    expect(prompt).toContain(testData.customer.email);
    expect(prompt).toContain(testData.customer.passport.number);
    expect(prompt).toContain(`**Adult 1:** ${testData.adults[0].firstName}`);
    expect(prompt).toContain(`**Child 1:** ${testData.children[0].firstName}`);
  });

  it('has no test data section when it is off', () => {
    expect(buildExecutionPrompt({ app: app(), rule, credentials: {} })).not.toContain('## Test Data');
  });

  it('points generated emails at the Mailosaur inbox', () => {
    const prompt = buildExecutionPrompt({
      app: app(),
      rule,
      credentials: {},
      testData,
      mailosaur: { api_key: 'key', server_id: 'abcd1234' },
    });
    expect(prompt).toContain('`abcd1234.mailosaur.net`');
  });

  it('keeps the Mailosaur API key out of the prompt', () => {
    const prompt = buildExecutionPrompt({
      app: app(),
      rule,
      credentials: {},
      mailosaur: { api_key: 'secret-key-123', server_id: 'abcd1234' },
    });
    expect(prompt).not.toContain('secret-key-123');
    expect(prompt).toContain('mcp__mailosaur__search_messages');
    expect(prompt).toContain('mcp__mailosaur__get_message');
    expect(prompt).not.toContain('curl');
  });

  it('writes names as they are, not HTML-escaped', () => {
    const data = structuredClone(testData);
    data.customer.lastName = "O'Brien";
    const prompt = buildExecutionPrompt({ app: app(), rule, credentials: {}, testData: data });
    expect(prompt).toContain("O'Brien");
    expect(prompt).not.toContain('&#x27;');
  });
});

describe('execution prompt: payments', () => {
  it('stops before paying unless the site is in payment test mode', () => {
    for (const a of [app(), app(false)]) {
      const prompt = buildExecutionPrompt({ app: a, rule, credentials: {}, testData });
      expect(prompt).toContain('is **not** marked as being in payment test mode');
      expect(prompt).toContain('Never complete a payment');
      expect(prompt).not.toContain('you may complete the payment');
      expect(prompt).toContain('"skipped": true');
    }
  });

  it('allows paying with published test cards in payment test mode', () => {
    const prompt = buildExecutionPrompt({ app: app(true), rule, credentials: {}, testData });
    expect(prompt).toContain('you may complete the payment');
    expect(prompt).toContain('4242 4242 4242 4242');
    expect(prompt).toContain('Never enter any other card');
  });
});
