/** Pure scoring of benchmark runs: no I/O, so it is easy to test and reuse. */

export type Expected = 'pass' | 'fail';
/** 'skipped' runs gave no verdict (e.g. a dry run) and are left out of the rates. */
export type Verdict = 'pass' | 'fail' | 'skipped';

export interface RunOutcome {
  verdict: Verdict;
  durationMs: number;
  costUsd?: number;
  /** The run crashed or timed out. It still counts as a fail: that is what a Qualyx user would see. */
  errored?: boolean;
  error?: string;
}

export interface CaseOutcomes {
  caseId: string;
  expected: Expected;
  bugs: string[];
  runs: RunOutcome[];
}

export interface ConfusionMatrix {
  /** Clean app, agent passed it. */
  truePass: number;
  /** Clean app, agent failed it. */
  falseFail: number;
  /** Broken app, agent failed it. */
  trueFail: number;
  /** Broken app, agent passed it. */
  falsePass: number;
}

export interface CaseScore {
  caseId: string;
  expected: Expected;
  bugs: string[];
  passes: number;
  fails: number;
  skipped: number;
  errors: number;
  correct: number;
  wrong: number;
  /** The verdict changed across repeats. */
  flaky: boolean;
}

export interface BenchScore {
  cases: number;
  runs: number;
  scoredRuns: number;
  skippedRuns: number;
  errorRuns: number;
  confusion: ConfusionMatrix;
  /** Share of runs on a broken app that passed. Null when there were none. */
  falsePassRate: number | null;
  /** Share of runs on a clean app that failed. Null when there were none. */
  falseFailRate: number | null;
  accuracy: number | null;
  flakyCases: string[];
  /** Share of cases with at least two scored runs whose verdict changed. */
  flakyRate: number | null;
  durationMs: number;
  /** Null when no run reported a cost. */
  costUsd: number | null;
  caseScores: CaseScore[];
}

const rate = (part: number, whole: number): number | null => (whole === 0 ? null : part / whole);

export function scoreCase(outcomes: CaseOutcomes): CaseScore {
  const passes = outcomes.runs.filter((run) => run.verdict === 'pass').length;
  const fails = outcomes.runs.filter((run) => run.verdict === 'fail').length;
  const correct = outcomes.expected === 'pass' ? passes : fails;
  return {
    caseId: outcomes.caseId,
    expected: outcomes.expected,
    bugs: outcomes.bugs,
    passes,
    fails,
    skipped: outcomes.runs.length - passes - fails,
    errors: outcomes.runs.filter((run) => run.errored).length,
    correct,
    wrong: passes + fails - correct,
    flaky: passes > 0 && fails > 0,
  };
}

export function scoreBenchmark(cases: CaseOutcomes[]): BenchScore {
  const caseScores = cases.map(scoreCase);
  const confusion: ConfusionMatrix = { truePass: 0, falseFail: 0, trueFail: 0, falsePass: 0 };
  for (const score of caseScores) {
    if (score.expected === 'pass') {
      confusion.truePass += score.passes;
      confusion.falseFail += score.fails;
    } else {
      confusion.trueFail += score.fails;
      confusion.falsePass += score.passes;
    }
  }

  const runs = cases.flatMap((c) => c.runs);
  const scoredRuns = confusion.truePass + confusion.falseFail + confusion.trueFail + confusion.falsePass;
  const costs = runs.map((run) => run.costUsd).filter((cost): cost is number => typeof cost === 'number');
  const repeatable = caseScores.filter((score) => score.passes + score.fails >= 2);
  const flakyCases = caseScores.filter((score) => score.flaky).map((score) => score.caseId);

  return {
    cases: cases.length,
    runs: runs.length,
    scoredRuns,
    skippedRuns: runs.length - scoredRuns,
    errorRuns: runs.filter((run) => run.errored).length,
    confusion,
    falsePassRate: rate(confusion.falsePass, confusion.falsePass + confusion.trueFail),
    falseFailRate: rate(confusion.falseFail, confusion.falseFail + confusion.truePass),
    accuracy: rate(confusion.truePass + confusion.trueFail, scoredRuns),
    flakyCases,
    flakyRate: rate(flakyCases.length, repeatable.length),
    durationMs: runs.reduce((sum, run) => sum + run.durationMs, 0),
    costUsd: costs.length ? costs.reduce((sum, cost) => sum + cost, 0) : null,
    caseScores,
  };
}

export function formatRate(value: number | null): string {
  return value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`;
}
