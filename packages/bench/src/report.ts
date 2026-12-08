import type { BenchReport } from './runner.js';
import { formatRate } from './scoring.js';

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}

/** Text for one Markdown table cell: backslashes and pipes escaped, on one line. */
export const markdownCell = (text: string) => text.replace(/[\\|]/g, '\\$&').replace(/\s+/g, ' ').trim();
const clip = (text: string, max = 200) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Short summary lines, shared by the Markdown report and the console. */
export function summaryLines(report: BenchReport): string[] {
  const { score } = report;
  const { confusion: m } = score;
  const brokenRuns = m.falsePass + m.trueFail;
  const cleanRuns = m.falseFail + m.truePass;
  return [
    `False-pass rate: ${formatRate(score.falsePassRate)} (${m.falsePass} of ${brokenRuns} runs on a broken app passed)`,
    `False-fail rate: ${formatRate(score.falseFailRate)} (${m.falseFail} of ${cleanRuns} runs on a working app failed)`,
    `Accuracy: ${formatRate(score.accuracy)} of ${score.scoredRuns} runs`,
    `Flaky cases: ${score.flakyCases.length}${score.flakyCases.length ? ` (${score.flakyCases.join(', ')})` : ''}` +
      (score.flakyRate === null ? ' (needs --repeat 2 or more)' : `, ${formatRate(score.flakyRate)} of repeated cases`),
    `Errors (crash or timeout, counted as fail): ${score.errorRuns}; skipped: ${score.skippedRuns}`,
    `Agent time: ${formatDuration(score.durationMs)}; wall clock: ${formatDuration(report.wallClockMs)}`,
    `Cost: ${score.costUsd === null ? 'not reported by this Qualyx version' : `$${score.costUsd.toFixed(2)}`}`,
  ];
}

export function renderMarkdown(report: BenchReport): string {
  const { score, settings } = report;
  const m = score.confusion;
  const lines: string[] = [
    '# Qualyx accuracy benchmark',
    '',
    `${report.startedAt} · ${score.cases} cases × ${settings.repeat} repeats · retries ${settings.retries} · ` +
      `timeout ${Math.round(settings.timeoutMs / 1000)}s`,
    '',
    '| | Agent passed | Agent failed |',
    '|---|---|---|',
    `| Working app (should pass) | ${m.truePass} | ${m.falseFail} false fail |`,
    `| Broken app (should fail) | ${m.falsePass} false pass | ${m.trueFail} |`,
    '',
    ...summaryLines(report).map((line) => `- ${line}`),
    '',
  ];

  const wrong = score.caseScores.filter((s) => s.wrong > 0);
  if (wrong.length) {
    lines.push('## Wrong verdicts', '', '| Case | Bugs | Expected | Wrong runs | Agent said |', '|---|---|---|---|---|');
    for (const s of wrong) {
      const c = report.cases.find((x) => x.caseId === s.caseId);
      const wrongVerdict = s.expected === 'pass' ? 'fail' : 'pass';
      const said = c?.runs.find((run) => run.verdict === wrongVerdict)?.error ?? '';
      lines.push(
        `| ${s.caseId} | ${s.bugs.join(', ') || 'none'} | ${s.expected} | ${s.wrong} of ${s.passes + s.fails} | ` +
          `${markdownCell(clip(said))} |`,
      );
    }
    lines.push('');
  }

  lines.push('## All cases', '', '| Case | Bugs | Expected | Passed | Failed | Skipped | Result |', '|---|---|---|---|---|---|---|');
  for (const s of score.caseScores) {
    const result = s.flaky ? 'flaky' : s.wrong > 0 ? 'wrong' : s.correct > 0 ? 'correct' : 'no verdict';
    lines.push(
      `| ${s.caseId} | ${s.bugs.join(', ') || 'none'} | ${s.expected} | ${s.passes} | ${s.fails} | ${s.skipped} | ${result} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}
