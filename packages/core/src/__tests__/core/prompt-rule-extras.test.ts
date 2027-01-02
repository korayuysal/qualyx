import { describe, it, expect } from 'vitest';
import { buildPrompt, buildExecutionPrompt } from '../../prompt-builder.js';
import { generateTestData } from '../../test-data.js';
import type { App, Rule } from '../../types/index.js';

const base: Rule = { id: 'checkout', name: 'Checkout', severity: 'high', steps: ['Buy a ticket'] };
const app = (rule: Rule): App => ({ name: 'Shop', url: 'https://shop.example.com', rules: [rule] });
const builders = [
  ['buildPrompt', buildPrompt],
  ['buildExecutionPrompt', buildExecutionPrompt],
] as const;

describe.each(builders)('%s: rule test_data and on_failure', (_name, build) => {
  it('lists nested test_data as flat key/value lines', () => {
    const rule: Rule = {
      ...base,
      test_data: { passenger: { first_name: 'John', email: 'john.doe@test.com' }, seats: 2 },
    };
    const prompt = build({ app: app(rule), rule, credentials: {} });

    expect(prompt).toContain('## Rule Test Data');
    expect(prompt).toContain(
      '**passenger:** {"first_name":"John","email":"john.doe@test.com"}'
    );
    expect(prompt).toContain('**seats:** 2');
    expect(prompt).not.toContain('[object Object]');
  });

  it('keeps empty nested objects', () => {
    const rule: Rule = { ...base, test_data: { metadata: {} } };
    const prompt = build({ app: app(rule), rule, credentials: {} });
    expect(prompt).toContain('**metadata:** {}');
  });

  it('keeps a literal dotted key apart from a nested key', () => {
    const rule: Rule = { ...base, test_data: { 'contact.name': 'Jane', contact: { name: 'John' } } };
    const prompt = build({ app: app(rule), rule, credentials: {} });
    expect(prompt).toContain('**contact.name:** Jane');
    expect(prompt).toContain('**contact:** {"name":"John"}');
  });

  it('writes arrays as JSON', () => {
    const rule: Rule = { ...base, test_data: { tags: ['a', 'b'] } };
    expect(build({ app: app(rule), rule, credentials: {} })).toContain('**tags:** ["a","b"]');
  });

  it('lists on_failure actions as bullets', () => {
    const rule: Rule = { ...base, on_failure: ['screenshot', 'Note the visible error banner'] };
    const prompt = build({ app: app(rule), rule, credentials: {} });

    expect(prompt).toContain('## If the Test Fails');
    expect(prompt).toContain('- screenshot\n');
    expect(prompt).toContain('- Note the visible error banner\n');
  });

  it('adds neither section when the rule sets neither field', () => {
    const prompt = build({ app: app(base), rule: base, credentials: {} });
    expect(prompt).not.toContain('## Rule Test Data');
    expect(prompt).not.toContain('## If the Test Fails');

    const empty: Rule = { ...base, test_data: {}, on_failure: [] };
    expect(build({ app: app(empty), rule: empty, credentials: {} })).toBe(prompt);
  });

  it('shows both the generated and the rule test data', () => {
    const rule: Rule = { ...base, test_data: { coupon: 'SAVE10' } };
    const testData = generateTestData({ seed: 's', refDate: new Date('2026-12-06T10:00:00Z'), adults: 1, children: 0 });
    const prompt = build({ app: app(rule), rule, credentials: {}, testData });

    expect(prompt).toContain('## Test Data');
    expect(prompt).toContain('## Rule Test Data');
    expect(prompt).toContain('They take precedence over any generated data above');
  });

  it('does not HTML-escape values', () => {
    const rule: Rule = { ...base, test_data: { last_name: "O'Brien" } };
    const prompt = build({ app: app(rule), rule, credentials: {} });
    expect(prompt).toContain("O'Brien");
    expect(prompt).not.toContain('&#x27;');
  });
});
