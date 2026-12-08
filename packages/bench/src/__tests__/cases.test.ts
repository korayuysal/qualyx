import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { RuleSchema } from '@qualyx/core';
import { BUGS } from '../bugs.js';
import { CASES_FILE, loadCases, parseCases } from '../cases.js';
import { selectCases } from '../cli.js';

describe('benchmark cases', () => {
  const cases = loadCases();

  it('has at least 20 cases, with clean runs that must pass and buggy runs that must fail', () => {
    expect(cases.length).toBeGreaterThanOrEqual(20);
    expect(cases.filter((c) => c.expect === 'pass' && c.bugs.length === 0).length).toBeGreaterThanOrEqual(5);
    expect(cases.filter((c) => c.expect === 'fail').every((c) => c.bugs.length > 0)).toBe(true);
  });

  it('parses every rule with the Qualyx rule schema', () => {
    const raw = parse(readFileSync(CASES_FILE, 'utf-8')) as { rules: unknown[] };
    for (const rule of raw.rules) {
      expect(RuleSchema.safeParse(rule).success, JSON.stringify(rule)).toBe(true);
    }
  });

  it('only references existing bugs, and plants every bug in at least one case that must fail', () => {
    const known = new Set(BUGS.map((bug) => bug.id));
    for (const c of cases) for (const bug of c.bugs) expect(known.has(bug), `${c.id}: ${bug}`).toBe(true);
    const caught = new Set(cases.filter((c) => c.expect === 'fail').flatMap((c) => c.bugs));
    expect([...known].filter((id) => !caught.has(id))).toEqual([]);
  });

  it('does not give the bug away in the rule the agent reads', () => {
    for (const c of cases) {
      const ruleText = JSON.stringify(c.rule).toLowerCase();
      for (const bug of c.bugs) expect(ruleText, c.id).not.toContain(bug);
    }
  });

  it('rejects unknown bugs, unknown rules, duplicate ids and invalid rules', () => {
    const rules = 'rules:\n  - { id: r1, name: Rule, steps: [Open the shop] }\n';
    expect(() => parseCases(`${rules}cases:\n  - { id: c1, rule: r1, bugs: [nope], expect: fail }\n`)).toThrow(
      'unknown bug nope',
    );
    expect(() => parseCases(`${rules}cases:\n  - { id: c1, rule: r2, expect: pass }\n`)).toThrow('unknown rule r2');
    expect(() =>
      parseCases(`${rules}cases:\n  - { id: c1, rule: r1, expect: pass }\n  - { id: c1, rule: r1, expect: pass }\n`),
    ).toThrow('duplicate case c1');
    expect(() => parseCases('rules:\n  - { id: r1, name: Rule, steps: [] }\ncases:\n  - { id: c1, rule: r1, expect: pass }\n')).toThrow(
      'rules.0.steps',
    );
  });

  it('filters cases by id and count', () => {
    const ids = [cases[3].id, cases[1].id];
    expect(selectCases(cases, ids).map((c) => c.id)).toEqual([cases[1].id, cases[3].id]);
    expect(selectCases(cases, [], 2)).toHaveLength(2);
    expect(() => selectCases(cases, ['no-such-case'])).toThrow('Unknown case: no-such-case');
  });
});
