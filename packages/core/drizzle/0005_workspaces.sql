-- Migration 0005: workspaces with per-workspace roles. Every scenario, schedule, run, integration and invite
-- belongs to one workspace. Existing data moves into the "Default" workspace; existing users join it, admins as
-- admin and members as editor (what they could do before). users.role stays: "admin" is now the platform admin,
-- who can see and manage every workspace.

CREATE TABLE IF NOT EXISTS "workspaces" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "name" text NOT NULL,
  "slug" text NOT NULL UNIQUE,
  "created_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "workspaces_slug_format" CHECK ("slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$')
);

CREATE TABLE IF NOT EXISTS "workspace_members" (
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "role" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("workspace_id", "user_id"),
  CONSTRAINT "workspace_members_role_check" CHECK ("role" IN ('admin', 'editor', 'runner', 'viewer'))
);
CREATE INDEX IF NOT EXISTS "idx_workspace_members_user_id" ON "workspace_members" ("user_id");

INSERT INTO "workspaces" ("id", "name", "slug")
VALUES ('00000000-0000-4000-8000-000000000001', 'Default', 'default')
ON CONFLICT DO NOTHING;

ALTER TABLE "scenarios" ADD COLUMN IF NOT EXISTS "workspace_id" uuid REFERENCES "workspaces"("id") ON DELETE CASCADE;
ALTER TABLE "schedules" ADD COLUMN IF NOT EXISTS "workspace_id" uuid REFERENCES "workspaces"("id") ON DELETE CASCADE;
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "workspace_id" uuid REFERENCES "workspaces"("id") ON DELETE CASCADE;
ALTER TABLE "integrations" ADD COLUMN IF NOT EXISTS "workspace_id" uuid REFERENCES "workspaces"("id") ON DELETE CASCADE;
ALTER TABLE "invite_codes" ADD COLUMN IF NOT EXISTS "workspace_id" uuid REFERENCES "workspaces"("id") ON DELETE CASCADE;
ALTER TABLE "invite_codes" ADD COLUMN IF NOT EXISTS "role" text NOT NULL DEFAULT 'editor';
ALTER TABLE "invite_codes" DROP CONSTRAINT IF EXISTS "invite_codes_role_check";
ALTER TABLE "invite_codes" ADD CONSTRAINT "invite_codes_role_check" CHECK ("role" IN ('admin', 'editor', 'runner', 'viewer'));

UPDATE "scenarios" SET "workspace_id" = '00000000-0000-4000-8000-000000000001' WHERE "workspace_id" IS NULL;
UPDATE "schedules" SET "workspace_id" = '00000000-0000-4000-8000-000000000001' WHERE "workspace_id" IS NULL;
UPDATE "runs" SET "workspace_id" = '00000000-0000-4000-8000-000000000001' WHERE "workspace_id" IS NULL;
UPDATE "integrations" SET "workspace_id" = '00000000-0000-4000-8000-000000000001' WHERE "workspace_id" IS NULL;
UPDATE "invite_codes" SET "workspace_id" = '00000000-0000-4000-8000-000000000001' WHERE "workspace_id" IS NULL;

ALTER TABLE "scenarios" ALTER COLUMN "workspace_id" SET NOT NULL;
ALTER TABLE "schedules" ALTER COLUMN "workspace_id" SET NOT NULL;
ALTER TABLE "runs" ALTER COLUMN "workspace_id" SET NOT NULL;
ALTER TABLE "integrations" ALTER COLUMN "workspace_id" SET NOT NULL;
ALTER TABLE "invite_codes" ALTER COLUMN "workspace_id" SET NOT NULL;

-- Defaults keep the previous release working while it still runs (the deploy migrates before it restarts the
-- app) and after a rollback to it. The app always sets workspace_id itself.
ALTER TABLE "scenarios" ALTER COLUMN "workspace_id" SET DEFAULT '00000000-0000-4000-8000-000000000001';
ALTER TABLE "schedules" ALTER COLUMN "workspace_id" SET DEFAULT '00000000-0000-4000-8000-000000000001';
ALTER TABLE "runs" ALTER COLUMN "workspace_id" SET DEFAULT '00000000-0000-4000-8000-000000000001';
ALTER TABLE "integrations" ALTER COLUMN "workspace_id" SET DEFAULT '00000000-0000-4000-8000-000000000001';
ALTER TABLE "invite_codes" ALTER COLUMN "workspace_id" SET DEFAULT '00000000-0000-4000-8000-000000000001';

CREATE INDEX IF NOT EXISTS "idx_scenarios_workspace_id" ON "scenarios" ("workspace_id");
CREATE INDEX IF NOT EXISTS "idx_schedules_workspace_id" ON "schedules" ("workspace_id");
CREATE INDEX IF NOT EXISTS "idx_runs_workspace_id_started_at" ON "runs" ("workspace_id", "started_at");
CREATE INDEX IF NOT EXISTS "idx_integrations_workspace_id" ON "integrations" ("workspace_id");

INSERT INTO "workspace_members" ("workspace_id", "user_id", "role")
SELECT '00000000-0000-4000-8000-000000000001', "id", CASE WHEN "role" = 'admin' THEN 'admin' ELSE 'editor' END
FROM "users"
ON CONFLICT DO NOTHING;
