import { describe, it, expect } from 'vitest';
import { DEFAULT_RUN_LIMITS, evaluateBudgetLimits, evaluateRunLimits, monthStartUtc, platformMonthlyBudgetUsd, type RunUsage } from '../../run-limits.js';

const now = new Date('2026-12-07T10:00:00Z');
const idle: RunUsage = { runsLastDay: 0, oldestRunLastDay: null, runningNow: 0, spentThisMonthUsd: 0, platformSpentThisMonthUsd: 0 };
const limits = { maxRunsPerDay: 10, maxConcurrentRuns: 2, monthlyBudgetUsd: 5 };

describe('evaluateBudgetLimits', () => {
  it('refuses on the workspace budget and on the platform budget, platform first', () => {
    expect(evaluateBudgetLimits(limits, { ...idle, spentThisMonthUsd: 5 }, null, now)?.code).toBe('monthly_budget');
    const both = { ...idle, spentThisMonthUsd: 5, platformSpentThisMonthUsd: 95 };
    expect(evaluateBudgetLimits(limits, both, 95, now)?.code).toBe('platform_budget');
  });

  it('ignores the daily and concurrent limits', () => {
    expect(evaluateBudgetLimits(limits, { ...idle, runsLastDay: 10, runningNow: 2 }, null, now)).toBeNull();
  });
});

describe('evaluateRunLimits', () => {
  it('lets a run start under every limit', () => {
    expect(evaluateRunLimits(limits, { ...idle, runsLastDay: 9, runningNow: 1, spentThisMonthUsd: 4.99 }, 100, now)).toBeNull();
  });

  it('stops at the concurrent limit and asks to retry in a minute', () => {
    expect(evaluateRunLimits(limits, { ...idle, runningNow: 2 }, null, now)).toMatchObject({
      code: 'concurrent_runs',
      retryAfterSeconds: 60,
    });
  });

  it('stops at the daily limit until the oldest run of the window is 24 hours old', () => {
    const oldest = new Date('2026-12-06T13:00:00Z');
    expect(evaluateRunLimits(limits, { ...idle, runsLastDay: 10, oldestRunLastDay: oldest }, null, now)).toMatchObject({
      code: 'daily_runs',
      retryAfterSeconds: 3 * 3600,
    });
  });

  it('stops at the workspace budget until next month', () => {
    const refusal = evaluateRunLimits(limits, { ...idle, spentThisMonthUsd: 5 }, null, now);
    expect(refusal).toMatchObject({ code: 'monthly_budget' });
    expect(refusal!.message).toContain('$5.00');
    expect(refusal!.retryAfterSeconds).toBe((Date.UTC(2027, 0, 1) - now.getTime()) / 1000);
  });

  it('stops every workspace once the platform budget is used, before the workspace limits', () => {
    const usage = { ...idle, platformSpentThisMonthUsd: 95, runningNow: 5 };
    expect(evaluateRunLimits(limits, usage, 95, now)).toMatchObject({ code: 'platform_budget' });
    expect(evaluateRunLimits(limits, { ...idle, platformSpentThisMonthUsd: 95 }, null, now)).toBeNull();
  });

  it('treats a zero limit as "no runs"', () => {
    expect(evaluateRunLimits({ ...limits, maxConcurrentRuns: 0 }, idle, null, now)?.code).toBe('concurrent_runs');
    expect(evaluateRunLimits({ ...limits, monthlyBudgetUsd: 0 }, idle, null, now)?.code).toBe('monthly_budget');
  });

  it('has defaults that allow a normal day', () => {
    expect(evaluateRunLimits(DEFAULT_RUN_LIMITS, { ...idle, runsLastDay: 10, runningNow: 1 }, null, now)).toBeNull();
  });
});

describe('budget helpers', () => {
  it('reads the platform budget, ignoring bad values', () => {
    expect(platformMonthlyBudgetUsd({ QUALYX_MONTHLY_BUDGET_USD: '95' })).toBe(95);
    expect(platformMonthlyBudgetUsd({ QUALYX_MONTHLY_BUDGET_USD: ' ' })).toBeNull();
    expect(platformMonthlyBudgetUsd({ QUALYX_MONTHLY_BUDGET_USD: 'lots' })).toBeNull();
    expect(platformMonthlyBudgetUsd({ QUALYX_MONTHLY_BUDGET_USD: '-1' })).toBeNull();
    expect(platformMonthlyBudgetUsd({})).toBeNull();
  });

  it('starts the month in UTC', () => {
    expect(monthStartUtc(new Date('2026-12-31T23:30:00-05:00')).toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
});
