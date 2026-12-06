-- Migration 0004: Mailosaur test inbox as an integration type, and per-scenario switches for
-- generated test data and payment test mode.

ALTER TABLE "integrations" DROP CONSTRAINT IF EXISTS "integrations_type_check";
ALTER TABLE "integrations"
  ADD CONSTRAINT "integrations_type_check"
  CHECK ("type" IN ('slack', 'teams', 'telegram', 'email', 'sms', 'webhook', 'mailosaur'));

ALTER TABLE "scenarios" ADD COLUMN IF NOT EXISTS "test_data_enabled" boolean NOT NULL DEFAULT false;
ALTER TABLE "scenarios" ADD COLUMN IF NOT EXISTS "payment_test_mode" boolean NOT NULL DEFAULT false;
ALTER TABLE "test_results" ADD COLUMN IF NOT EXISTS "test_data_json" jsonb;
