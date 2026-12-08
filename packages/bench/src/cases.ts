import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { z } from 'zod';
import { RuleSchema, type Rule } from '@qualyx/core';
import { getBug } from './bugs.js';
import type { Expected } from './scoring.js';

export const CASES_FILE = fileURLToPath(new URL('../cases.yml', import.meta.url));

export interface BenchCase {
  id: string;
  rule: Rule;
  bugs: string[];
  expect: Expected;
}

const CaseSchema = z.object({
  id: z.string().regex(/^[a-z0-9.-]+$/, 'use lowercase letters, digits, dots and dashes'),
  rule: z.string().min(1),
  bugs: z.array(z.string()).default([]),
  expect: z.enum(['pass', 'fail']),
});

const CasesFileSchema = z
  .object({
    rules: z.array(RuleSchema).min(1),
    cases: z.array(CaseSchema).min(1),
  })
  .superRefine((file, ctx) => {
    const ruleIds = new Set<string>();
    file.rules.forEach((rule, i) => {
      if (ruleIds.has(rule.id)) ctx.addIssue({ code: 'custom', path: ['rules', i, 'id'], message: `duplicate rule ${rule.id}` });
      ruleIds.add(rule.id);
    });
    const caseIds = new Set<string>();
    file.cases.forEach((c, i) => {
      if (caseIds.has(c.id)) ctx.addIssue({ code: 'custom', path: ['cases', i, 'id'], message: `duplicate case ${c.id}` });
      caseIds.add(c.id);
      if (!ruleIds.has(c.rule)) ctx.addIssue({ code: 'custom', path: ['cases', i, 'rule'], message: `unknown rule ${c.rule}` });
      c.bugs.forEach((bug, j) => {
        if (!getBug(bug)) ctx.addIssue({ code: 'custom', path: ['cases', i, 'bugs', j], message: `unknown bug ${bug}` });
      });
    });
  });

/** Parses and validates a cases file. Rules go through the same Zod schema as a qualyx.yml rule. */
export function parseCases(yaml: string): BenchCase[] {
  const result = CasesFileSchema.safeParse(parse(yaml));
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `- ${issue.path.join('.')}: ${issue.message}`);
    throw new Error(`Invalid benchmark cases:\n${issues.join('\n')}`);
  }
  const rules = new Map(result.data.rules.map((rule) => [rule.id, rule]));
  return result.data.cases.map((c) => ({ id: c.id, rule: rules.get(c.rule)!, bugs: c.bugs, expect: c.expect }));
}

export function loadCases(path: string = CASES_FILE): BenchCase[] {
  return parseCases(readFileSync(path, 'utf-8'));
}
