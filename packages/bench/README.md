# Qualyx accuracy benchmark

Measures how often Qualyx gives the wrong verdict: it passes a broken app (false pass), fails a working one
(false fail), or changes its mind across repeats (flaky).

It runs real Qualyx rules through the real Executor (Claude Code + a browser) against a small demo shop
(`app/`) with 15 planted bugs (`src/bugs.ts`). Each case (`cases.yml`) is a rule, the bugs switched on and the
verdict a correct QA agent must give.

## Run it

Needs the Claude Code CLI with browser automation working, as for any Qualyx run, and a built core.

```bash
npm run build -w packages/core
npm run bench -- --repeat 1               # prints the plan and stops
npm run bench -- --yes --repeat 3         # runs it
npm run bench -- --yes --case cart-quantities.total-wrong,cart-quantities.clean
npm run bench -- --serve                  # only start the shop, with one URL per bug, to explore by hand
```

Options: `--repeat`, `--case`, `--max-cases`, `--concurrency` (default 2), `--timeout` (seconds per run,
default 300), `--retries` (default 0; the product default is 2, which lowers false fails and raises false passes),
`--out`. Keep the `--` so npm passes the flags on.

Results go to `results/` (gitignored): `bench-<time>.json` with every run, and `bench-<time>.md`.

## Cost

Every case run is one Claude Code session that drives a browser for 1 to 4 minutes. Expect very roughly
$0.20 to $1 per run, so $5 to $25 for the 25 cases once, times `--repeat`. The plan line shows the number of
runs before anything starts. The report shows the real cost if the Executor reports `costUsd`.

## Reading the numbers

- **False-pass rate**: runs on a broken app that passed / all runs on a broken app. The number that hurts
  customers: Qualyx said green and the bug shipped.
- **False-fail rate**: runs on a working app that failed / all runs on a working app. Noise that teaches people
  to ignore red runs. Includes `*.unrelated-bug` cases, where a bug is on but the rule does not touch it.
- **Flaky cases**: the verdict changed across repeats. Needs `--repeat 2` or more.
- **Errors**: a crash or timeout. Counted as a fail, as a Qualyx user would see it, and listed apart.

With 25 cases a single wrong run moves a rate by several points: compare runs with `--repeat 3` or more.

## Add a case

1. If it needs a new bug, add it to `BUGS` in `src/bugs.ts`: patches are find-and-replace on the served
   files, so the clean app has no trace of the bug. Then add a symptom check for it in
   `src/__tests__/demo-app.test.ts`; the test fails until you do.
2. Add or reuse a rule under `rules:` in `cases.yml`. Write it like a real user would, and never name the bug.
3. Add the case under `cases:` with its `bugs` and `expect: pass | fail`.
4. Run `npx vitest run packages/bench`: it checks the rule against the Qualyx schema, the bug ids, and that
   each bug really shows up in the served app.
