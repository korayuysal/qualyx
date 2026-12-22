import { CronExpressionParser } from 'cron-parser';

export function validateCron(expression: string): { valid: true } | { valid: false; error: string } {
  // cron-parser 5 reads H as a random value, picked again on every parse. THU is the only name with an H.
  if (/H/i.test(expression.replace(/THU/gi, ''))) return { valid: false, error: 'H (a random value) is not supported' };
  try {
    CronExpressionParser.parse(expression);
    return { valid: true };
  } catch (e) {
    return { valid: false, error: e instanceof Error ? e.message : 'Invalid cron expression' };
  }
}

export function computeNextRunAt(expression: string, from: Date = new Date()): Date {
  return CronExpressionParser.parse(expression, { currentDate: from }).next().toDate();
}

export function previewNextRuns(expression: string, count = 3, from: Date = new Date()): Date[] {
  const interval = CronExpressionParser.parse(expression, { currentDate: from });
  const runs: Date[] = [];
  for (let i = 0; i < count; i++) {
    runs.push(interval.next().toDate());
  }
  return runs;
}
