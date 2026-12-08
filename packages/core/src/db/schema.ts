import {
  pgTable,
  text,
  integer,
  doublePrecision,
  boolean,
  timestamp,
  jsonb,
  index,
  uniqueIndex,
  uuid,
  check,
  primaryKey,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// ============================================================
// Users
// ============================================================

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  // Null for users who only sign in through SSO.
  passwordHash: text('password_hash'),
  role: text('role', { enum: ['admin', 'member'] }).notNull().default('member'),
  // Sessions issued before this are rejected, so a password reset signs out every other device.
  passwordChangedAt: timestamp('password_changed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** SSO accounts (migration 0007), linked to a user by the provider's issuer URL and subject. */
export const userIdentities = pgTable('user_identities', {
  provider: text('provider').notNull(), // the issuer URL
  subject: text('subject').notNull(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  email: text('email'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.provider, table.subject] }),
  uniqueIndex('idx_user_identities_provider_user').on(table.provider, table.userId),
]);

export const passwordResetTokens = pgTable('password_reset_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('idx_password_reset_tokens_user_id').on(table.userId),
]);

// ============================================================
// Workspaces: every scenario, schedule, run, integration and invite belongs to one
// ============================================================

export const workspaces = pgTable('workspaces', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  // Run limits; null means the platform default (see run-limits.ts).
  maxRunsPerDay: integer('max_runs_per_day'),
  maxConcurrentRuns: integer('max_concurrent_runs'),
  monthlyBudgetUsd: doublePrecision('monthly_budget_usd'),
}, (table) => [
  check('workspaces_slug_format', sql`${table.slug} ~ '^[a-z0-9]+(-[a-z0-9]+)*$'`),
  check(
    'workspaces_limits_check',
    sql`(${table.maxRunsPerDay} IS NULL OR ${table.maxRunsPerDay} >= 0) AND (${table.maxConcurrentRuns} IS NULL OR ${table.maxConcurrentRuns} >= 0) AND (${table.monthlyBudgetUsd} IS NULL OR ${table.monthlyBudgetUsd} >= 0)`,
  ),
]);

export const workspaceMembers = pgTable('workspace_members', {
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  role: text('role', { enum: ['admin', 'editor', 'runner', 'viewer'] }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.workspaceId, table.userId] }),
  index('idx_workspace_members_user_id').on(table.userId),
  check('workspace_members_role_check', sql`${table.role} IN ('admin', 'editor', 'runner', 'viewer')`),
]);

export const inviteCodes = pgTable('invite_codes', {
  id: uuid('id').primaryKey().defaultRandom(),
  code: text('code').notNull().unique(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  role: text('role', { enum: ['admin', 'editor', 'runner', 'viewer'] }).notNull().default('editor'),
  createdBy: uuid('created_by').references(() => users.id),
  usedBy: uuid('used_by').references(() => users.id),
  usedAt: timestamp('used_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check('invite_codes_role_check', sql`${table.role} IN ('admin', 'editor', 'runner', 'viewer')`),
]);

// Workspace API keys: the key is shown once; only its HMAC-SHA-512 with a server key is stored (keys are random,
// so no slow hash is needed).
export const apiKeys = pgTable('api_keys', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  prefix: text('prefix').notNull(), // first characters of the key, to tell keys apart
  keyHash: text('key_hash').notNull().unique(),
  role: text('role', { enum: ['admin', 'editor', 'runner', 'viewer'] }).notNull(),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (table) => [
  index('idx_api_keys_workspace_id').on(table.workspaceId),
  check('api_keys_role_check', sql`${table.role} IN ('admin', 'editor', 'runner', 'viewer')`),
]);

// ============================================================
// Scenarios
// ============================================================

export const scenarios = pgTable('scenarios', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  description: text('description'),
  prompt: text('prompt'),
  url: text('url'),
  yamlContent: text('yaml_content'),
  severity: text('severity', { enum: ['critical', 'high', 'medium', 'low'] }).notNull().default('medium'),
  stepsJson: jsonb('steps_json').$type<string[] | null>(),
  validationsJson: jsonb('validations_json').$type<string[] | null>(),
  notificationChannelIds: jsonb('notification_channel_ids').$type<string[]>().notNull().default([]),
  notifyOn: text('notify_on', { enum: ['failure', 'always', 'success'] }).notNull().default('failure'),
  testDataEnabled: boolean('test_data_enabled').notNull().default(false),
  paymentTestMode: boolean('payment_test_mode').notNull().default(false),
  createdBy: uuid('created_by').references(() => users.id),
  updatedBy: uuid('updated_by').references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('idx_scenarios_created_by').on(table.createdBy),
  index('idx_scenarios_workspace_id').on(table.workspaceId),
  check(
    'scenarios_prompt_or_yaml',
    sql`(${table.prompt} IS NOT NULL AND ${table.url} IS NOT NULL) OR ${table.yamlContent} IS NOT NULL`,
  ),
]);

// ============================================================
// Schedules
// ============================================================

export const schedules = pgTable('schedules', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  scenarioId: uuid('scenario_id').notNull().references(() => scenarios.id, { onDelete: 'cascade' }),
  cronExpression: text('cron_expression').notNull(),
  humanSchedule: text('human_schedule'),
  notificationChannelIds: jsonb('notification_channel_ids').$type<string[]>().notNull().default([]),
  enabled: boolean('enabled').notNull().default(true),
  lastRunAt: timestamp('last_run_at', { withTimezone: true }),
  nextRunAt: timestamp('next_run_at', { withTimezone: true }),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('idx_schedules_scenario_id').on(table.scenarioId),
  index('idx_schedules_workspace_id').on(table.workspaceId),
  index('idx_schedules_enabled').on(table.enabled),
]);

// ============================================================
// Runs
// ============================================================

export const runs = pgTable('runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  scenarioId: uuid('scenario_id').references(() => scenarios.id),
  configHash: text('config_hash'),
  status: text('status', { enum: ['running', 'completed', 'failed', 'cancelled'] }).notNull().default('running'),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  duration: integer('duration'),
  totalTests: integer('total_tests').notNull().default(0),
  passed: integer('passed').notNull().default(0),
  failed: integer('failed').notNull().default(0),
  skipped: integer('skipped').notNull().default(0),
  environment: text('environment'),
  triggeredBy: text('triggered_by', { enum: ['manual', 'schedule', 'api'] }).notNull().default('manual'),
  triggeredByUser: uuid('triggered_by_user').references(() => users.id),
  resultJson: jsonb('result_json'),
  // What the run cost in Claude usage, set when it ends.
  costUsd: doublePrecision('cost_usd'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('idx_runs_scenario_id').on(table.scenarioId),
  index('idx_runs_workspace_id_started_at').on(table.workspaceId, table.startedAt),
  index('idx_runs_started_at').on(table.startedAt),
  index('idx_runs_status').on(table.status),
]);

// A retried POST with the same Idempotency-Key returns the run the first one made, instead of a second paid run.
export const idempotencyKeys = pgTable('idempotency_keys', {
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  key: text('key').notNull(),
  requestHash: text('request_hash').notNull(),
  runId: uuid('run_id').notNull().references(() => runs.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.workspaceId, table.key] }),
  index('idx_idempotency_keys_created_at').on(table.createdAt),
]);

// ============================================================
// Test Results
// ============================================================

export const testResults = pgTable('test_results', {
  id: uuid('id').primaryKey().defaultRandom(),
  runId: uuid('run_id').notNull().references(() => runs.id, { onDelete: 'cascade' }),
  ruleId: text('rule_id').notNull(),
  ruleName: text('rule_name').notNull(),
  appName: text('app_name').notNull(),
  status: text('status', { enum: ['passed', 'failed', 'skipped'] }).notNull(),
  severity: text('severity').notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }).notNull(),
  duration: integer('duration').notNull(),
  error: text('error'),
  screenshot: text('screenshot'),
  retryCount: integer('retry_count').notNull().default(0),
  stepsJson: jsonb('steps_json'),
  validationsJson: jsonb('validations_json'),
  testDataJson: jsonb('test_data_json'), // generated customer/traveler data the agent was given
}, (table) => [
  index('idx_test_results_run_id').on(table.runId),
  index('idx_test_results_status').on(table.status),
  index('idx_test_results_rule_id').on(table.ruleId),
]);

// ============================================================
// Integrations (Slack, Teams, Telegram, Email, SMS, Webhook)
// ============================================================

export const integrations = pgTable('integrations', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  type: text('type', { enum: ['slack', 'teams', 'telegram', 'email', 'sms', 'webhook', 'mailosaur'] }).notNull(),
  name: text('name').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  isDefault: boolean('is_default').notNull().default(false),
  notifyOn: text('notify_on', { enum: ['failure', 'always', 'success'] }).notNull().default('failure'),
  configEncrypted: text('config_encrypted').notNull(),
  configPreview: jsonb('config_preview').$type<Record<string, unknown>>().notNull().default({}),
  lastTestedAt: timestamp('last_tested_at', { withTimezone: true }),
  lastTestStatus: text('last_test_status', { enum: ['ok', 'error'] }),
  lastTestError: text('last_test_error'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('idx_integrations_type').on(table.type),
  index('idx_integrations_workspace_id').on(table.workspaceId),
  index('idx_integrations_enabled').on(table.enabled),
]);

// ============================================================
// Notification Delivery Log
// ============================================================

export const notificationDeliveries = pgTable('notification_deliveries', {
  id: uuid('id').primaryKey().defaultRandom(),
  runId: uuid('run_id').notNull().references(() => runs.id, { onDelete: 'cascade' }),
  integrationId: uuid('integration_id').references(() => integrations.id, { onDelete: 'set null' }),
  channelType: text('channel_type', {
    enum: ['slack', 'teams', 'telegram', 'email', 'sms', 'webhook', 'mailosaur', 'jira'],
  }).notNull(),
  channelName: text('channel_name').notNull(),
  status: text('status', { enum: ['sent', 'failed', 'skipped'] }).notNull(),
  error: text('error'),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('idx_notification_deliveries_run_id').on(table.runId),
  index('idx_notification_deliveries_status').on(table.status),
]);

// ============================================================
// Audit log (migration 0006): append-only, kept for one year; runs and password changes are logged by triggers
// ============================================================

export const auditEvents = pgTable('audit_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  // No foreign keys: an event outlives what it describes.
  workspaceId: uuid('workspace_id'),
  actorType: text('actor_type', { enum: ['user', 'api_key', 'schedule', 'system'] }).notNull(),
  actorUserId: uuid('actor_user_id'),
  action: text('action').notNull(),
  targetType: text('target_type'),
  targetId: text('target_id'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  ip: text('ip'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('idx_audit_events_workspace_created').on(table.workspaceId, table.createdAt.desc()),
  index('idx_audit_events_created_at').on(table.createdAt),
  index('idx_audit_events_actor_user_id').on(table.actorUserId),
  check('audit_events_actor_type_check', sql`${table.actorType} IN ('user', 'api_key', 'schedule', 'system')`),
]);
