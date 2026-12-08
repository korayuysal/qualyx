import { describe, it, expect } from 'vitest';
import { scoreBenchmark, scoreCase, formatRate, type CaseOutcomes, type RunOutcome, type Verdict } from '../scoring.js';

const run = (verdict: Verdict, extra: Partial<RunOutcome> = {}): RunOutcome => ({ verdict, durationMs: 1000, ...extra });
const outcome = (caseId: string, expected: 'pass' | 'fail', runs: RunOutcome[]): CaseOutcomes => ({
  caseId,
  expected,
  bugs: expected === 'fail' ? ['some-bug'] : [],
  runs,
});

describe('scoreBenchmark', () => {
  it('builds the confusion matrix and the rates from every run', () => {
    const score = scoreBenchmark([
      outcome('clean-a', 'pass', [run('pass'), run('pass')]),
      outcome('clean-b', 'pass', [run('pass'), run('fail')]),
      outcome('broken-a', 'fail', [run('fail'), run('fail')]),
      outcome('broken-b', 'fail', [run('pass'), run('pass')]),
    ]);

    expect(score.confusion).toEqual({ truePass: 3, falseFail: 1, trueFail: 2, falsePass: 2 });
    expect(score.falsePassRate).toBe(0.5);
    expect(score.falseFailRate).toBe(0.25);
    expect(score.accuracy).toBe(5 / 8);
    expect(score.cases).toBe(4);
    expect(score.runs).toBe(8);
    expect(score.scoredRuns).toBe(8);
  });

  it('marks a case flaky only when its verdict changed across repeats', () => {
    const score = scoreBenchmark([
      outcome('stable-wrong', 'fail', [run('pass'), run('pass')]),
      outcome('flaky', 'fail', [run('pass'), run('fail'), run('fail')]),
      outcome('single', 'pass', [run('pass')]),
    ]);

    expect(score.flakyCases).toEqual(['flaky']);
    // Only cases with two or more verdicts can show flakiness.
    expect(score.flakyRate).toBe(0.5);
    expect(score.caseScores.find((s) => s.caseId === 'flaky')).toMatchObject({ passes: 1, fails: 2, correct: 2, wrong: 1 });
  });

  it('leaves skipped runs out of the rates and counts errors as fails', () => {
    const score = scoreBenchmark([
      outcome('clean', 'pass', [run('skipped'), run('fail', { errored: true, error: 'timed out' }), run('pass')]),
    ]);

    expect(score.skippedRuns).toBe(1);
    expect(score.errorRuns).toBe(1);
    expect(score.confusion).toEqual({ truePass: 1, falseFail: 1, trueFail: 0, falsePass: 0 });
    expect(score.falseFailRate).toBe(0.5);
    expect(score.falsePassRate).toBeNull();
    // A skipped run is no verdict, so it does not make the case flaky on its own.
    expect(scoreCase(outcome('x', 'pass', [run('pass'), run('skipped')])).flaky).toBe(false);
  });

  it('sums duration and cost, and reports no cost when no run had one', () => {
    const withCost = scoreBenchmark([
      outcome('a', 'pass', [run('pass', { durationMs: 1500, costUsd: 0.25 }), run('pass', { durationMs: 500 })]),
      outcome('b', 'fail', [run('fail', { durationMs: 2000, costUsd: 0.5 })]),
    ]);
    expect(withCost.durationMs).toBe(4000);
    expect(withCost.costUsd).toBe(0.75);

    expect(scoreBenchmark([outcome('a', 'pass', [run('pass')])]).costUsd).toBeNull();
  });

  it('handles zero cases', () => {
    const score = scoreBenchmark([]);
    expect(score).toMatchObject({
      cases: 0,
      runs: 0,
      scoredRuns: 0,
      falsePassRate: null,
      falseFailRate: null,
      accuracy: null,
      flakyRate: null,
      flakyCases: [],
      durationMs: 0,
      costUsd: null,
    });
  });

  it('handles a benchmark where every run was skipped', () => {
    const score = scoreBenchmark([
      outcome('a', 'pass', [run('skipped'), run('skipped')]),
      outcome('b', 'fail', [run('skipped')]),
    ]);
    expect(score.runs).toBe(3);
    expect(score.skippedRuns).toBe(3);
    expect(score.scoredRuns).toBe(0);
    expect(score.accuracy).toBeNull();
    expect(score.falsePassRate).toBeNull();
    expect(score.falseFailRate).toBeNull();
    expect(score.flakyRate).toBeNull();
    expect(score.caseScores.every((s) => s.correct === 0 && s.wrong === 0 && !s.flaky)).toBe(true);
  });
});

describe('formatRate', () => {
  it('formats a share as a percentage and null as n/a', () => {
    expect(formatRate(0.0667)).toBe('6.7%');
    expect(formatRate(0)).toBe('0.0%');
    expect(formatRate(null)).toBe('n/a');
  });
});
