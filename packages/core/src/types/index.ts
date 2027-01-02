import { z } from 'zod';
import type { TestDataSet } from '../test-data.js';

export const HttpUrlSchema = z
  .string()
  .url()
  .refine(
    (val) => {
      try {
        const u = new URL(val);
        return u.protocol === 'http:' || u.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'URL must use http:// or https://' },
  );

export const HttpsUrlSchema = z
  .string()
  .url()
  .refine(
    (val) => {
      try {
        const u = new URL(val);
        if (u.protocol === 'https:') return true;
        return (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') && u.protocol === 'http:';
      } catch {
        return false;
      }
    },
    { message: 'Callback URL must use https://' },
  );

// ============================================================
// Zod Schemas for Configuration Validation
// ============================================================

export const StepSchema = z.union([
  z.string(),
  z.object({
    action: z.string(),
    hint: z.string().optional(),
    caution: z.string().optional(),
  }),
]);

export const RuleSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  severity: z.enum(['critical', 'high', 'medium', 'low']).default('medium'),
  timeout: z.number().positive().optional(),
  steps: z.array(StepSchema).min(1),
  validations: z.array(z.string()).optional(),
  on_failure: z.array(z.string()).optional(),
  test_data: z.record(z.string(), z.unknown()).optional(),
  schedule: z.string().optional(), // Cron expression for scheduling
  skip_setup: z.boolean().optional(), // Skip setup block for this rule
  generate_test_data: z.boolean().optional(), // Fake customer/traveler data for checkout and booking steps
});

export const AuthSchema = z.object({
  type: z.enum(['form-login', 'basic', 'bearer', 'cookie', 'none']).default('none'),
  credentials: z.record(z.string(), z.string()).optional(),
  login_url: z.string().url().optional(),
});

export const ScreenshotsConfigSchema = z.object({
  on_failure: z.boolean().default(true),
  on_success: z.boolean().default(false),
  each_step: z.boolean().default(false),
});

export const AppSchema = z.object({
  name: z.string().min(1),
  url: HttpUrlSchema,
  locale: z.string().optional(), // e.g. "cs" (Czech), "en", "de"
  environments: z.record(z.string(), HttpUrlSchema).optional(),
  auth: AuthSchema.optional(),
  screenshots: ScreenshotsConfigSchema.optional(),
  setup: z.array(z.string()).optional(), // Setup steps to run before rules
  // Only true when the site's payment provider runs in test/sandbox mode: then the agent may submit
  // payments with published test cards. Otherwise it stops before the final pay button.
  payment_test_mode: z.boolean().optional(),
  rules: z.array(RuleSchema).min(1),
});

export const OrganizationDefaultsSchema = z.object({
  timeout: z.number().positive().default(30000),
  retries: z.number().min(0).max(5).default(2),
  headless: z.boolean().default(true),
});

export const OrganizationSchema = z.object({
  name: z.string().min(1),
  defaults: OrganizationDefaultsSchema.optional(),
});

// ============================================================
// Notification & Integration Schemas
// ============================================================

export const SlackConfigSchema = z.object({
  webhook_url: z.string().min(1),
  on_failure: z.boolean().default(true),
  on_success: z.boolean().default(false),
  channel: z.string().optional(), // Override channel (if webhook supports it)
  mention_on_failure: z.array(z.string()).optional(), // User IDs to mention on failure
});

export const EmailConfigSchema = z.object({
  provider: z.enum(['smtp', 'cloudflare']).optional(), // unset means smtp
  smtp_host: z.string().min(1).optional(),
  smtp_port: z.number().default(587),
  smtp_secure: z.boolean().default(false), // true for 465, false for other ports
  smtp_user: z.string().min(1).optional(),
  smtp_pass: z.string().min(1).optional(),
  // Cloudflare Email Sending REST API
  cf_account_id: z.string().regex(/^[0-9a-f]{32}$/i, 'must be a 32-character Cloudflare account ID').optional(),
  cf_api_token: z.string().min(1).optional(),
  from: z.string().email(),
  to: z.array(z.string().email()).min(1),
  on_failure: z.boolean().default(true),
  on_success: z.boolean().default(false),
  subject_prefix: z.string().default('[Qualyx]'),
}).superRefine((cfg, ctx) => {
  const required = cfg.provider === 'cloudflare'
    ? (['cf_account_id', 'cf_api_token'] as const)
    : (['smtp_host', 'smtp_user', 'smtp_pass'] as const);
  for (const key of required) {
    if (!cfg[key]) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: `${key} is required for the ${cfg.provider ?? 'smtp'} provider` });
    }
  }
});

export const TeamsConfigSchema = z.object({
  webhook_url: z.string().url(),
  on_failure: z.boolean().default(true),
  on_success: z.boolean().default(false),
  mention_on_failure: z.array(z.string()).optional(), // User emails to mention
});

export const TelegramConfigSchema = z.object({
  bot_token: z.string().min(1),
  chat_id: z.string().min(1),
  message_thread_id: z.union([z.number().int(), z.string()]).optional(),
  api_base_url: z.string().url().optional(), // Override for local/mock testing
  on_failure: z.boolean().default(true),
  on_success: z.boolean().default(false),
});

export const SmsConfigSchema = z.object({
  provider: z.enum(['twilio', 'webhook']).default('twilio'),
  // Twilio fields
  account_sid: z.string().optional(),
  auth_token: z.string().optional(),
  from: z.string().optional(),
  // Generic SMS gateway webhook fields
  webhook_url: z.string().url().optional(),
  api_base_url: z.string().url().optional(), // Override Twilio API host for local/mock testing
  // Recipients (E.164 phone numbers, e.g. +15551234567)
  to: z.array(z.string().min(3)).min(1),
  on_failure: z.boolean().default(true),
  on_success: z.boolean().default(false),
});

export const GenericWebhookConfigSchema = z.object({
  url: z.string().url(),
  secret: z.string().optional(),
  on_failure: z.boolean().default(true),
  on_success: z.boolean().default(true),
});

export const JiraConfigSchema = z.object({
  base_url: z.string().url(),
  email: z.string().email(),
  api_token: z.string().min(1),
  project_key: z.string().min(1),
  create_issues: z.boolean().default(true),
  issue_type: z.string().default('Bug'),
  labels: z.array(z.string()).optional(),
  components: z.array(z.string()).optional(),
});

export const MailosaurNotificationConfigSchema = z.object({
  api_key: z.string().min(1),
  server_id: z.string().min(1),
  to: z.string().email(), // verified address or a Mailosaur server inbox
  on_failure: z.boolean().default(true),
  on_success: z.boolean().default(false),
  subject_prefix: z.string().default('[Qualyx]'),
});

export const MailosaurIntegrationConfigSchema = z.object({
  api_key: z.string().min(1),
  server_id: z.string().min(1),
  default_inbox: z.string().optional(), // e.g. test-inbox@xyz.mailosaur.net
});

export const NotificationsSchema = z.object({
  slack: SlackConfigSchema.optional(),
  email: EmailConfigSchema.optional(),
  teams: TeamsConfigSchema.optional(),
  telegram: TelegramConfigSchema.optional(),
  sms: SmsConfigSchema.optional(),
  mailosaur: MailosaurNotificationConfigSchema.optional(),
});

export const IntegrationsSchema = z.object({
  jira: JiraConfigSchema.optional(),
  mailosaur: MailosaurIntegrationConfigSchema.optional(),
});

export const QualyxConfigSchema = z.object({
  organization: OrganizationSchema,
  apps: z.array(AppSchema).min(1),
  notifications: NotificationsSchema.optional(),
  integrations: IntegrationsSchema.optional(),
});

// ============================================================
// TypeScript Types (inferred from Zod schemas)
// ============================================================

export type Step = z.infer<typeof StepSchema>;
export type Rule = z.infer<typeof RuleSchema>;
export type Auth = z.infer<typeof AuthSchema>;
export type ScreenshotsConfig = z.infer<typeof ScreenshotsConfigSchema>;
export type App = z.infer<typeof AppSchema>;
export type OrganizationDefaults = z.infer<typeof OrganizationDefaultsSchema>;
export type Organization = z.infer<typeof OrganizationSchema>;
export type SlackConfig = z.infer<typeof SlackConfigSchema>;
export type EmailConfig = z.infer<typeof EmailConfigSchema>;
export type TeamsConfig = z.infer<typeof TeamsConfigSchema>;
export type TelegramConfig = z.infer<typeof TelegramConfigSchema>;
export type SmsConfig = z.infer<typeof SmsConfigSchema>;
export type GenericWebhookConfig = z.infer<typeof GenericWebhookConfigSchema>;
export type JiraConfig = z.infer<typeof JiraConfigSchema>;
export type MailosaurNotificationConfig = z.infer<typeof MailosaurNotificationConfigSchema>;
export type MailosaurIntegrationConfig = z.infer<typeof MailosaurIntegrationConfigSchema>;
export type Notifications = z.infer<typeof NotificationsSchema>;
export type Integrations = z.infer<typeof IntegrationsSchema>;
export type QualyxConfig = z.infer<typeof QualyxConfigSchema>;

// ============================================================
// Execution Types
// ============================================================

export type TestStatus = 'passed' | 'failed' | 'skipped' | 'pending';

export interface PerformanceMetrics {
  pageLoadTime?: number;       // Time to load the page (ms)
  domContentLoaded?: number;   // DOMContentLoaded event time (ms)
  firstContentfulPaint?: number; // First Contentful Paint (ms)
  largestContentfulPaint?: number; // Largest Contentful Paint (ms)
  timeToInteractive?: number;  // Time to Interactive (ms)
  totalRequestCount?: number;  // Number of network requests
  totalTransferSize?: number;  // Total bytes transferred
}

export interface StepResult {
  step: string;
  status: TestStatus;
  timestamp: string;
  duration: number;
  error?: string;
  screenshot?: string;
  metrics?: PerformanceMetrics; // Performance metrics for this step
}

export interface ValidationResult {
  validation: string;
  passed: boolean;
  /** Not checked, e.g. it needed a payment the agent was not allowed to make. */
  skipped?: boolean;
  details?: string;
}

export interface TestResult {
  ruleId: string;
  ruleName: string;
  appName: string;
  status: TestStatus;
  severity: string;
  startedAt: string;
  completedAt: string;
  duration: number;
  steps: StepResult[];
  validations: ValidationResult[];
  error?: string;
  screenshot?: string;
  retryCount: number;
  metrics?: PerformanceMetrics; // Aggregated performance metrics for the test
  testData?: TestDataSet; // The generated data the agent was given, to reproduce a failure
  /** What Claude Code reported spending, all attempts together. Absent if it reported nothing. */
  costUsd?: number;
}

export interface RunResult {
  runId: string;
  startedAt: string;
  completedAt: string;
  duration: number;
  totalTests: number;
  passed: number;
  failed: number;
  skipped: number;
  results: TestResult[];
  environment: string;
  /** Claude Code spend for the whole run: every test and app setup. Absent if nothing was reported. */
  costUsd?: number;
}

// ============================================================
// Claude Code Runner Types
// ============================================================

export interface ClaudeRunnerOptions {
  timeout: number;
  headless: boolean;
  retries: number;
  dryRun: boolean;
  /** Aborting kills the Claude process. */
  signal?: AbortSignal;
  /** Extra environment for the Claude process, e.g. secrets that must not appear in the prompt. */
  env?: Record<string, string>;
  /** Copy the browser's screenshots here; without it, the reported screenshot comes back as base64. */
  screenshotDir?: string;
  /** Keep the browser off localhost, private networks and cloud metadata (the hosted worker). */
  blockPrivateNetwork?: boolean;
  /** Passed as --max-budget-usd: Claude stops once one attempt has spent this much. */
  maxBudgetUsd?: number;
  /** Also return the whole parsed JSON answer as `answer` (feature-verify). */
  keepAnswer?: boolean;
}

export interface ClaudeResponse {
  status: TestStatus;
  steps: StepResult[];
  validations: ValidationResult[];
  error?: string;
  screenshot?: string;
  /** The whole parsed JSON answer; only set when `keepAnswer` is on. Untrusted agent output. */
  answer?: Record<string, unknown>;
  /** `total_cost_usd` from `claude --output-format json`. */
  costUsd?: number;
  /** Claude stopped because it reached maxBudgetUsd. */
  budgetExceeded?: boolean;
}

// ============================================================
// Prompt Builder Types
// ============================================================

export interface MailosaurPromptHint {
  serverId: string;
  defaultInbox?: string;
  /** Full API key in exec prompts; masked "xxx****xxx" in dry-run previews. */
  apiKey: string;
}

export interface PromptContext {
  app: App;
  rule: Rule;
  environment?: string;
  credentials: Record<string, string>;
  previousAttempt?: {
    error: string;
    screenshot?: string;
    domSnippet?: string;
  };
  collectMetrics?: boolean;
  mailosaur?: MailosaurIntegrationConfig;
  testData?: TestDataSet;
}

// ============================================================
// Reporter Types
// ============================================================

export interface ReporterOptions {
  outputDir: string;
  verbose: boolean;
}

// ============================================================
// Storage Types
// ============================================================

export interface StoredRun {
  id: string;
  config_hash: string;
  started_at: string;
  completed_at: string;
  duration: number;
  total_tests: number;
  passed: number;
  failed: number;
  skipped: number;
  environment: string;
  results_json: string;
}

export interface StoredTestResult {
  id: string;
  run_id: string;
  rule_id: string;
  rule_name: string;
  app_name: string;
  status: TestStatus;
  severity: string;
  started_at: string;
  completed_at: string;
  duration: number;
  error?: string;
  screenshot?: string;
  retry_count: number;
  steps_json: string;
  validations_json: string;
}

// ============================================================
// CLI Types
// ============================================================

export interface RunOptions {
  app?: string;
  rule?: string;
  environment?: string;
  dryRun?: boolean;
  headed?: boolean;
  verbose?: boolean;
  retries?: number;
  timeout?: number;
  parallel?: boolean;         // Run tests in parallel
  maxParallel?: number;       // Maximum concurrent tests (default: 3)
  collectMetrics?: boolean;   // Collect performance metrics
}

export interface ListOptions {
  format?: 'table' | 'json';
}

export interface ValidateOptions {
  strict?: boolean;
}

// ============================================================
// Schedule Types
// ============================================================

export interface ScheduledRule {
  appName: string;
  ruleId: string;
  ruleName: string;
  schedule: string; // Cron expression
  severity: string;
}

export interface ScheduleExportOptions {
  format: 'cron' | 'github';
  projectPath?: string;
  outputFile?: string;
}

// ============================================================
// Integration Types
// ============================================================

export interface SlackNotificationPayload {
  runResult: RunResult;
  reportUrl?: string;
  config: QualyxConfig;
}

export interface JiraIssuePayload {
  testResult: TestResult;
  runId: string;
  config: QualyxConfig;
}
