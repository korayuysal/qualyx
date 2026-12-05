-- Migration 0002: Enforce enum CHECK constraints on integrations and scenarios/schedules.
-- Idempotent and safe on existing production databases.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'integrations_type_check'
  ) THEN
    ALTER TABLE "integrations"
      ADD CONSTRAINT "integrations_type_check"
      CHECK ("type" IN ('slack', 'teams', 'telegram', 'email', 'sms', 'webhook'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'integrations_notify_on_check'
  ) THEN
    ALTER TABLE "integrations"
      ADD CONSTRAINT "integrations_notify_on_check"
      CHECK ("notify_on" IN ('failure', 'always', 'success'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'scenarios_severity_check'
  ) THEN
    ALTER TABLE "scenarios"
      ADD CONSTRAINT "scenarios_severity_check"
      CHECK ("severity" IN ('critical', 'high', 'medium', 'low'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'scenarios_notify_on_check'
  ) THEN
    ALTER TABLE "scenarios"
      ADD CONSTRAINT "scenarios_notify_on_check"
      CHECK ("notify_on" IN ('failure', 'always', 'success'));
  END IF;
END $$;
