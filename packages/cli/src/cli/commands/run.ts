import chalk from 'chalk';
import {
  loadConfig,
  ConfigLoadError,
  Executor,
  ConsoleReporter,
  printDryRunPreview,
  generateHtmlReport,
  saveRunResult,
  sendAllNotifications,
} from '@qualyx/core';
import type { RunOptions, RunResult, QualyxConfig, NotificationChannelResult } from '@qualyx/core';

export interface RunCommandOptions extends RunOptions {
  config?: string;
  report?: boolean;
  reportDir?: string;
  save?: boolean;
  parallel?: boolean;
  maxParallel?: number;
  collectMetrics?: boolean;
}

const CHANNEL_LABELS: Record<NotificationChannelResult['channel'], string> = {
  slack: 'Slack',
  email: 'Email',
  teams: 'Teams',
  telegram: 'Telegram',
  sms: 'SMS',
  mailosaur: 'Mailosaur',
  jira: 'Jira',
};

export function formatSaveWarning(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `  Warning: Could not save results to storage: ${message}`;
}

/**
 * Process integrations (notifications, Jira issues) after a test run.
 */
export async function processIntegrations(
  runResult: RunResult,
  config: QualyxConfig,
  reportPath?: string
): Promise<void> {
  const results = await sendAllNotifications(runResult, config, reportPath);
  for (const r of results) {
    const label = CHANNEL_LABELS[r.channel];
    if (!r.ok) {
      const kind = r.channel === 'jira' ? 'integration' : 'notification';
      console.log(chalk.yellow(`  Warning: ${label} ${kind} failed: ${r.error}`));
    } else if (r.channel === 'jira') {
      if (r.jiraIssues.length > 0) {
        console.log(chalk.gray('  Jira issues processed:'));
        for (const issue of r.jiraIssues) {
          const action = issue.action === 'created' ? 'Created' : 'Updated';
          console.log(chalk.gray(`    ${action}: ${issue.issueKey} (${issue.testId})`));
        }
      }
    } else if (r.skipped) {
      console.log(chalk.gray(`  ${label} notification skipped (on_failure/on_success)`));
    } else {
      console.log(chalk.gray(`  ${label} notification sent`));
    }
  }
}

function printNoMatchingTests(config: QualyxConfig): void {
  console.log();
  console.log(chalk.yellow('  No tests match the specified filters'));
  console.log(chalk.gray(`  Apps: ${config.apps.map((a) => a.name).join(', ')}`));
  console.log(
    chalk.gray(`  Rules: ${config.apps.flatMap((a) => a.rules.map((r) => r.id)).join(', ')}`)
  );
  console.log();
}

type App = QualyxConfig['apps'][number];

export function checkEnvironment(
  apps: App[],
  environment: string
): { matched: App[]; missing: App[] } {
  const matched: App[] = [];
  const missing: App[] = [];
  for (const app of apps) {
    // Own-property check so names like "constructor" or "__proto__" don't match
    const has = Object.prototype.hasOwnProperty.call(app.environments ?? {}, environment);
    (has ? matched : missing).push(app);
  }
  return { matched, missing };
}

/** Returns false when no selected app defines the environment. */
function reportEnvironment(
  config: QualyxConfig,
  selected: Set<string>,
  environment: string
): boolean {
  const apps = config.apps.filter((a) => selected.has(a.name));
  const { matched, missing } = checkEnvironment(apps, environment);
  if (apps.length === 0 || missing.length === 0) return true;
  if (matched.length > 0) {
    const names = missing.map((a) => a.name).join(', ');
    console.log(
      chalk.yellow(
        `  Warning: ${names} have no environment "${environment}" and will use their default url`
      )
    );
    console.log();
    return true;
  }
  console.log();
  console.log(chalk.red(`  Unknown environment "${environment}".`));
  console.log(chalk.gray('  Environments per app:'));
  for (const app of apps) {
    const envs = Object.keys(app.environments ?? {});
    const list = envs.length > 0 ? envs.join(', ') : '(none, uses url)';
    console.log(chalk.gray(`    - ${app.name}: ${list}`));
  }
  console.log();
  return false;
}

export async function runRun(options: RunCommandOptions = {}): Promise<void> {
  try {
    // Load configuration
    const result = loadConfig(options.config);
    const config = result.config;

    // Show warnings
    if (result.warnings.length > 0) {
      console.log();
      console.log(chalk.yellow('  Warnings:'));
      for (const warning of result.warnings) {
        console.log(chalk.yellow(`    - ${warning}`));
      }
      console.log();
    }

    // Create executor
    const executor = new Executor(config, {
      app: options.app,
      rule: options.rule,
      environment: options.environment,
      dryRun: options.dryRun,
      headed: options.headed,
      verbose: options.verbose,
      retries: options.retries,
      timeout: options.timeout,
      parallel: options.parallel,
      maxParallel: options.maxParallel,
      collectMetrics: options.collectMetrics,
    });

    // Fail before running anything when the filters match no tests
    const previews = executor.getExecutionPreview();
    if (previews.length === 0) {
      printNoMatchingTests(config);
      process.exit(1);
    }

    // Fail before running anything when no selected app defines the environment
    if (
      options.environment &&
      !reportEnvironment(config, new Set(previews.map((p) => p.app)), options.environment)
    ) {
      process.exit(1);
      return;
    }

    // Handle dry-run mode
    if (options.dryRun) {
      printDryRunPreview(previews, options.verbose);
      return;
    }

    // Set up console reporter
    const consoleReporter = new ConsoleReporter({ verbose: options.verbose });
    const callbacks = consoleReporter.getCallbacks();

    // Execute tests with callbacks
    const runResult = await new Executor(config, {
      ...options,
      callbacks,
    }).run();

    // Save results to storage if enabled (default: true)
    if (options.save !== false) {
      try {
        saveRunResult(runResult, config);
      } catch (error) {
        // Non-fatal: log warning but continue
        console.log(chalk.yellow(formatSaveWarning(error)));
      }
    }

    // Generate HTML report if requested
    let reportPath: string | undefined;
    if (options.report) {
      try {
        reportPath = generateHtmlReport(
          runResult,
          { outputDir: options.reportDir || './qualyx-reports' },
          config.organization.name
        );
        console.log(chalk.green(`  HTML report generated: ${reportPath}`));
        console.log();
      } catch (error) {
        console.log(chalk.yellow(`  Warning: Could not generate HTML report`));
      }
    }

    // Send notifications and process integrations
    await processIntegrations(runResult, config, reportPath);

    // Exit with appropriate code
    if (runResult.failed > 0) {
      process.exit(1);
    }
  } catch (error) {
    if (error instanceof ConfigLoadError) {
      console.log();
      console.log(chalk.red(`  Configuration Error: ${error.message}`));
      console.log();
      process.exit(1);
    }

    // Handle Claude not available
    if (error instanceof Error && error.message.includes('Claude Code CLI')) {
      console.log();
      console.log(chalk.red(`  ${error.message}`));
      console.log();
      process.exit(1);
    }

    throw error;
  }
}
