import { and, count, eq, gte, sql, sum } from 'drizzle-orm';
import { runs, workspaces } from './db/schema.js';
import type { QualyxPgDatabase } from './password-reset.js';

/**
 * Every run spends Claude usage on the platform's Anthropic key, so each workspace has limits. A workspace's own
 * columns override these defaults; QUALYX_MONTHLY_BUDGET_USD caps all workspaces together.
 */
export const DEFAULT_RUN_LIMITS: RunLimits = { maxRunsPerDay: 50, maxConcurrentRuns: 2, monthlyBudgetUsd: 20 };

export interface RunLimits {
  maxRunsPerDay: number;
  maxConcurrentRuns: number;
  monthlyBudgetUsd: number;
}

export interface RunUsage {
  /** Runs started in the last 24 hours. */
  runsLastDay: number;
  /** Start of the oldest of those runs: the day limit frees up 24 hours after it. */
  oldestRunLastDay: Date | null;
  runningNow: number;
  spentThisMonthUsd: number;
  platformSpentThisMonthUsd: number;
}

export type LimitCode = 'concurrent_runs' | 'daily_runs' | 'monthly_budget' | 'platform_budget';

export interface LimitRefusal {
  code: LimitCode;
  message: string;
  /** Seconds until a retry can succeed, for a Retry-After header. */
  retryAfterSeconds: number;
}

type Exec = Pick<QualyxPgDatabase, 'select' | 'execute'>;

const DAY_MS = 24 * 60 * 60 * 1000;
const CONCURRENT_RETRY_SECONDS = 60;

/** The platform-wide monthly budget in USD, or null when not set. */
export function platformMonthlyBudgetUsd(env: Record<string, string | undefined> = process.env): number | null {
  const raw = env.QUALYX_MONTHLY_BUDGET_USD?.trim();
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export function monthStartUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

function nextMonthStartUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

const secondsUntil = (from: Date, to: Date) => Math.max(1, Math.ceil((to.getTime() - from.getTime()) / 1000));
const usd = (n: number) => `$${n.toFixed(2)}`;

/** Only the money limits. Safe to call while a run is going: that run counts as running and as today's run. */
export function evaluateBudgetLimits(
  limits: RunLimits,
  usage: RunUsage,
  platformBudgetUsd: number | null,
  now: Date,
): LimitRefusal | null {
  if (platformBudgetUsd !== null && usage.platformSpentThisMonthUsd >= platformBudgetUsd) {
    return {
      code: 'platform_budget',
      message: 'The service has used its test budget for this month. Runs start again next month.',
      retryAfterSeconds: secondsUntil(now, nextMonthStartUtc(now)),
    };
  }
  if (usage.spentThisMonthUsd >= limits.monthlyBudgetUsd) {
    return {
      code: 'monthly_budget',
      message: `This workspace has used its ${usd(limits.monthlyBudgetUsd)} budget for this month.`,
      retryAfterSeconds: secondsUntil(now, nextMonthStartUtc(now)),
    };
  }
  return null;
}

/** Whether one more run may start. Pure, so every rule is easy to test. */
export function evaluateRunLimits(
  limits: RunLimits,
  usage: RunUsage,
  platformBudgetUsd: number | null,
  now: Date,
): LimitRefusal | null {
  const budget = evaluateBudgetLimits(limits, usage, platformBudgetUsd, now);
  if (budget) return budget;
  if (usage.runsLastDay >= limits.maxRunsPerDay) {
    const frees = usage.oldestRunLastDay ? new Date(usage.oldestRunLastDay.getTime() + DAY_MS) : new Date(now.getTime() + DAY_MS);
    return {
      code: 'daily_runs',
      message: `This workspace has started ${limits.maxRunsPerDay} runs in the last 24 hours, its limit.`,
      retryAfterSeconds: secondsUntil(now, frees),
    };
  }
  if (usage.runningNow >= limits.maxConcurrentRuns) {
    return {
      code: 'concurrent_runs',
      message: `This workspace already has ${limits.maxConcurrentRuns} runs going, its limit. Wait for one to finish.`,
      retryAfterSeconds: CONCURRENT_RETRY_SECONDS,
    };
  }
  return null;
}

export async function workspaceRunLimits(exec: Exec, workspaceId: string): Promise<RunLimits> {
  const [row] = await exec
    .select({
      maxRunsPerDay: workspaces.maxRunsPerDay,
      maxConcurrentRuns: workspaces.maxConcurrentRuns,
      monthlyBudgetUsd: workspaces.monthlyBudgetUsd,
    })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  return {
    maxRunsPerDay: row?.maxRunsPerDay ?? DEFAULT_RUN_LIMITS.maxRunsPerDay,
    maxConcurrentRuns: row?.maxConcurrentRuns ?? DEFAULT_RUN_LIMITS.maxConcurrentRuns,
    monthlyBudgetUsd: row?.monthlyBudgetUsd ?? DEFAULT_RUN_LIMITS.monthlyBudgetUsd,
  };
}

export async function workspaceRunUsage(exec: Exec, workspaceId: string, now: Date): Promise<RunUsage> {
  const dayAgo = new Date(now.getTime() - DAY_MS);
  const month = monthStartUtc(now);
  const [day] = await exec
    .select({ n: count(), oldest: sql<string | null>`min(${runs.startedAt})` })
    .from(runs)
    .where(and(eq(runs.workspaceId, workspaceId), gte(runs.startedAt, dayAgo)));
  const [running] = await exec
    .select({ n: count() })
    .from(runs)
    .where(and(eq(runs.workspaceId, workspaceId), eq(runs.status, 'running')));
  const [spent] = await exec
    .select({ usd: sum(runs.costUsd) })
    .from(runs)
    .where(and(eq(runs.workspaceId, workspaceId), gte(runs.startedAt, month)));
  const [platform] = await exec.select({ usd: sum(runs.costUsd) }).from(runs).where(gte(runs.startedAt, month));
  return {
    runsLastDay: Number(day?.n ?? 0),
    oldestRunLastDay: day?.oldest ? new Date(day.oldest) : null,
    runningNow: Number(running?.n ?? 0),
    spentThisMonthUsd: Number(spent?.usd ?? 0),
    platformSpentThisMonthUsd: Number(platform?.usd ?? 0),
  };
}

/**
 * Call inside the transaction that inserts the run, right before the insert. The lock makes concurrent requests for
 * one workspace take turns, so two of them cannot both see a free slot. It is released when the transaction ends.
 */
export async function checkRunLimits(
  tx: Exec,
  workspaceId: string,
  now: Date = new Date(),
  platformBudgetUsd: number | null = platformMonthlyBudgetUsd(),
): Promise<LimitRefusal | null> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`qualyx-runs:${workspaceId}`}))`);
  const limits = await workspaceRunLimits(tx, workspaceId);
  const usage = await workspaceRunUsage(tx, workspaceId, now);
  return evaluateRunLimits(limits, usage, platformBudgetUsd, now);
}

/** Mid-run check of the money limits only. No lock: it only reads, and a one-test overshoot is acceptable. */
export async function checkBudgetLimits(
  exec: Exec,
  workspaceId: string,
  now: Date = new Date(),
  platformBudgetUsd: number | null = platformMonthlyBudgetUsd(),
): Promise<LimitRefusal | null> {
  const limits = await workspaceRunLimits(exec, workspaceId);
  const usage = await workspaceRunUsage(exec, workspaceId, now);
  return evaluateBudgetLimits(limits, usage, platformBudgetUsd, now);
}

/** Thrown inside a run's transaction to roll it back when a limit refuses the run. */
export class RunLimitError extends Error {
  constructor(public readonly refusal: LimitRefusal) {
    super(refusal.message);
    this.name = 'RunLimitError';
  }
}
