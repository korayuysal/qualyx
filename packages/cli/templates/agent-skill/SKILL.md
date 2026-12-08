---
name: qualyx
description: Write and run plain-English browser QA tests with Qualyx (qualyx.yml). Use when asked to add, change or run an end-to-end / QA test of a web flow, to check a feature works in a real browser after a change, or to verify a page against a Jira ticket or Figma design.
---

# Qualyx

Qualyx runs browser tests written in plain English. Tests live in `qualyx.yml`. Each run drives a real browser
through Claude Code and Playwright, so a run takes minutes and costs tokens: run one rule, not the whole suite.

Call the CLI as `qualyx`. If it is not installed, use `npx qualyx`.

## Add or change a test
1. Find the config: `qualyx.yml` (or `.qualyx.yml`, `qualyx.yaml`) at the project root. If there is none, run
   `qualyx init` and edit the starter file.
2. Add a rule under the right app. See `reference.md` for every field.
   - `id`: kebab-case, unique in the app. `name`: one line a person can read.
   - `steps`: what a user does, one action per step, in order. Say what to click or type, not how to find it.
     Add a `hint` only when the element is hard to find.
   - `validations`: what must be true at the end. Each one is checkable on the page.
   - `severity`: `critical` for login, checkout and other money paths; otherwise `high`, `medium` or `low`.
3. Never write secrets in the file. Use `${ENV_VAR}` and tell the user which variables to set.
4. Run `qualyx validate`. Fix every error before going on.
5. Run `qualyx run --dry-run --verbose --rule <id>` to see the prompt the browser agent will get.

## Run a test
- `qualyx run --rule <id>`: one rule. Add `--app <name>` if the id is used in several apps.
- `--environment <name>` runs against a URL from the app's `environments` (for example `staging`).
- `--headed` shows the browser; use it only when the user is watching.
- Exit code 0 means every test passed, 1 means a test failed or the config is invalid.

Ask before running the whole suite (`qualyx run` with no filters) or against production.

## Read the result
`qualyx history --limit 1 --format json` prints the last run. For each entry in `results`, look at `status`,
`error`, and the `steps` and `validations` that failed. `screenshot` is a path to the failure screenshot: open it.

When a test fails, decide which side is wrong before changing anything:
- The app is broken: report it, or fix the app code if that is your task. Do not weaken the test to make it pass.
- The test is wrong (a step is unclear, the flow changed on purpose): fix the rule, validate, run it again.

`qualyx report` writes an HTML report of the last run to `./qualyx-reports/`.

## Verify a feature against a ticket or design
`qualyx feature-verify --url <page-url> --jira <KEY-123>` and/or `--figma <figma-url-with-node-id>` checks a page
against the ticket's acceptance criteria or the design. It needs `JIRA_BASE_URL`, `JIRA_EMAIL` and
`JIRA_API_TOKEN` for Jira, or `FIGMA_TOKEN` for Figma; if they are missing, tell the user which ones to set.

## Hosted Qualyx
If the project uses the hosted Qualyx app and its MCP server is connected, the `qualyx.run_qa_test`,
`qualyx.get_qa_report` and `qualyx.list_recent_runs` tools do the same against a deployed URL without a local
`qualyx.yml`.
