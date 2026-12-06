-- Migration 0006: audit log. Who changed what, and every run, kept for one year.
-- Rows have no foreign keys on purpose: an event must outlive the scenario, run or user it describes.

CREATE TABLE IF NOT EXISTS "audit_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid,
  "actor_type" text NOT NULL,
  "actor_user_id" uuid,
  "action" text NOT NULL,
  "target_type" text,
  "target_id" text,
  "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "ip" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "audit_events_actor_type_check" CHECK ("actor_type" IN ('user', 'api_key', 'schedule', 'system'))
);
CREATE INDEX IF NOT EXISTS "idx_audit_events_workspace_created" ON "audit_events" ("workspace_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "idx_audit_events_created_at" ON "audit_events" ("created_at");
CREATE INDEX IF NOT EXISTS "idx_audit_events_actor_user_id" ON "audit_events" ("actor_user_id");

-- Append-only: nothing may change an event, and only events older than the one-year retention may be deleted.
CREATE OR REPLACE FUNCTION "audit_events_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."created_at" > now() - interval '365 days' THEN
      RAISE EXCEPTION 'audit events are kept for 365 days';
    END IF;
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'audit events cannot be changed';
END;
$$;
DROP TRIGGER IF EXISTS "audit_events_no_change" ON "audit_events";
CREATE TRIGGER "audit_events_no_change" BEFORE UPDATE OR DELETE ON "audit_events"
  FOR EACH ROW EXECUTE FUNCTION "audit_events_guard"();
DROP TRIGGER IF EXISTS "audit_events_no_truncate" ON "audit_events";
CREATE TRIGGER "audit_events_no_truncate" BEFORE TRUNCATE ON "audit_events"
  FOR EACH STATEMENT EXECUTE FUNCTION "audit_events_guard"();

-- Runs are logged by the database, so every way a run starts or ends (web, API, MCP, schedule, worker, watchdog)
-- is covered. A request names who did it with set_config('qualyx.actor_type' / 'qualyx.actor_user_id' / 'qualyx.actor_ip',
-- ..., true) in its transaction (setAuditActor); otherwise the run's own columns say who started it.
CREATE OR REPLACE FUNCTION "audit_run_event"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_actor_type text := nullif(current_setting('qualyx.actor_type', true), '');
  v_actor_user uuid := nullif(current_setting('qualyx.actor_user_id', true), '')::uuid;
  v_ip text := nullif(current_setting('qualyx.actor_ip', true), '');
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF v_actor_type IS NULL THEN
      v_actor_user := NEW."triggered_by_user";
      v_actor_type := CASE
        WHEN NEW."triggered_by_user" IS NOT NULL THEN 'user'
        WHEN NEW."triggered_by" = 'schedule' THEN 'schedule'
        WHEN NEW."triggered_by" = 'api' THEN 'api_key'
        ELSE 'system'
      END;
    END IF;
    INSERT INTO "audit_events" ("workspace_id", "actor_type", "actor_user_id", "action", "target_type", "target_id", "metadata", "ip")
    VALUES (NEW."workspace_id", v_actor_type, v_actor_user, 'run.started', 'run', NEW."id"::text,
      jsonb_build_object('scenarioId', NEW."scenario_id", 'triggeredBy', NEW."triggered_by"), v_ip);
  ELSIF NEW."status" IS DISTINCT FROM OLD."status" THEN
    INSERT INTO "audit_events" ("workspace_id", "actor_type", "actor_user_id", "action", "target_type", "target_id", "metadata", "ip")
    VALUES (NEW."workspace_id", coalesce(v_actor_type, 'system'), v_actor_user, 'run.' || NEW."status", 'run', NEW."id"::text,
      jsonb_build_object('scenarioId', NEW."scenario_id", 'from', OLD."status", 'passed', NEW."passed",
        'failed', NEW."failed", 'duration', NEW."duration"), v_ip);
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS "runs_audit" ON "runs";
CREATE TRIGGER "runs_audit" AFTER INSERT OR UPDATE OF "status" ON "runs"
  FOR EACH ROW EXECUTE FUNCTION "audit_run_event"();

-- Passwords change only through a reset link, which proves the user is acting.
CREATE OR REPLACE FUNCTION "audit_password_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."password_hash" IS DISTINCT FROM OLD."password_hash" THEN
    INSERT INTO "audit_events" ("actor_type", "actor_user_id", "action", "target_type", "target_id", "ip")
    VALUES ('user', NEW."id", 'user.password_changed', 'user', NEW."id"::text,
      nullif(current_setting('qualyx.actor_ip', true), ''));
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS "users_password_audit" ON "users";
CREATE TRIGGER "users_password_audit" AFTER UPDATE OF "password_hash" ON "users"
  FOR EACH ROW EXECUTE FUNCTION "audit_password_change"();
