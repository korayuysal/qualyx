import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { BUGS } from './bugs.js';
import { loadCases, type BenchCase } from './cases.js';
import { plannedRuns, runBenchmark, RESULTS_DIR } from './runner.js';
import { summaryLines } from './report.js';
import { startDemoServer } from './server.js';

const USAGE = `Usage: npm run bench -w packages/bench -- [options]

Runs every benchmark case through the real Qualyx Executor (Claude Code + a browser) against a demo shop
with planted bugs, and reports false passes, false fails and flaky cases. It spends Claude credits.

Options:
  --yes                 Start the runs. Without it, only the plan is printed.
  --repeat <n>          Runs per case (default 1). Use 2 or more to measure flakiness.
  --case <id>           Only this case; repeat the flag or separate ids with commas.
  --max-cases <n>       Only the first n cases (after --case).
  --concurrency <n>     Claude runs at the same time (default 2).
  --timeout <seconds>   Per run (default 300).
  --retries <n>         Qualyx retries after a failed run (default 0; the product default is 2).
  --out <dir>           Where to write the JSON and Markdown report (default packages/bench/results).
  --serve [--port <n>]  Only start the demo shop and print a URL per bug, to explore it by hand.
  --help`;

export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

const consoleIo: CliIo = { out: (line) => console.log(line), err: (line) => console.error(line) };

function positiveInt(name: string, value: string | undefined, fallback: number, min = 1): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) throw new Error(`--${name} must be a whole number of at least ${min}`);
  return n;
}

export function selectCases(all: BenchCase[], ids: string[], maxCases?: number): BenchCase[] {
  let selected = all;
  if (ids.length) {
    const unknown = ids.filter((id) => !all.some((c) => c.id === id));
    if (unknown.length) throw new Error(`Unknown case: ${unknown.join(', ')}`);
    selected = all.filter((c) => ids.includes(c.id));
  }
  return maxCases === undefined ? selected : selected.slice(0, maxCases);
}

async function serve(port: number, io: CliIo): Promise<number> {
  const server = await startDemoServer({ port });
  io.out(`Clean shop: ${server.url}`);
  for (const bug of BUGS) io.out(`${bug.id.padEnd(30)} ${server.variantUrl([bug.id])}  ${bug.title}`);
  io.out('Press Ctrl+C to stop.');
  await new Promise<void>((resolve) => process.once('SIGINT', () => resolve()));
  await server.close();
  return 0;
}

/** Returns the exit code. */
export async function main(argv: string[], io: CliIo = consoleIo): Promise<number> {
  let args;
  try {
    args = parseArgs({
      args: argv,
      options: {
        yes: { type: 'boolean', default: false },
        repeat: { type: 'string' },
        case: { type: 'string', multiple: true, default: [] },
        'max-cases': { type: 'string' },
        concurrency: { type: 'string' },
        timeout: { type: 'string' },
        retries: { type: 'string' },
        out: { type: 'string' },
        serve: { type: 'boolean', default: false },
        port: { type: 'string' },
        help: { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (err) {
    io.err(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    io.out(USAGE);
    return 0;
  }

  try {
    if (args.serve) return await serve(positiveInt('port', args.port, 0, 0), io);

    const settings = {
      repeat: positiveInt('repeat', args.repeat, 1),
      concurrency: positiveInt('concurrency', args.concurrency, 2),
      timeoutMs: positiveInt('timeout', args.timeout, 300) * 1000,
      retries: positiveInt('retries', args.retries, 0, 0),
    };
    const ids = args.case.flatMap((value) => value.split(',')).map((id) => id.trim()).filter(Boolean);
    const maxCases = args['max-cases'] === undefined ? undefined : positiveInt('max-cases', args['max-cases'], 1);
    const cases = selectCases(loadCases(), ids, maxCases);

    const runs = plannedRuns(cases.length, settings);
    const upTo = runs.max > runs.min ? ` (up to ${runs.max} with retries)` : '';
    io.out(`Plan: ${cases.length} cases × ${settings.repeat} repeats = ${runs.min} Claude runs${upTo}.`);
    if (!args.yes) {
      io.err('Each run drives a real browser with Claude Code and costs money. Add --yes to start.');
      return 1;
    }

    const { report, jsonPath, markdownPath } = await runBenchmark({
      ...settings,
      cases,
      outDir: args.out ?? RESULTS_DIR,
      log: io.out,
    });
    io.out('');
    for (const line of summaryLines(report)) io.out(line);
    io.out(`Report: ${markdownPath}`);
    io.out(`Data: ${jsonPath}`);
    return 0;
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
