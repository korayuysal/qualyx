-- Migration 0009: run limits per workspace (null = platform default), the cost of each run, and idempotency keys so
-- a retried API request does not start a second paid run.

ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "max_runs_per_day" integer;
ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "max_concurrent_runs" integer;
ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "monthly_budget_usd" double precision;
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_limits_check" CHECK (
  ("max_runs_per_day" IS NULL OR "max_runs_per_day" >= 0)
  AND ("max_concurrent_runs" IS NULL OR "max_concurrent_runs" >= 0)
  AND ("monthly_budget_usd" IS NULL OR "monthly_budget_usd" >= 0)
);

ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "cost_usd" double precision;

CREATE TABLE IF NOT EXISTS "idempotency_keys" (
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "key" text NOT NULL,
  "request_hash" text NOT NULL,
  "run_id" uuid NOT NULL REFERENCES "runs"("id") ON DELETE CASCADE,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("workspace_id", "key")
);
CREATE INDEX IF NOT EXISTS "idx_idempotency_keys_created_at" ON "idempotency_keys" ("created_at");
