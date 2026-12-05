-- Migration 0001: Integrations Hub, Notification Delivery Log, and AI Flow Builder metadata.
-- Idempotent and safe for both fresh databases and live production upgrades.

CREATE TABLE IF NOT EXISTS "integrations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "type" text NOT NULL,
  "name" text NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "is_default" boolean DEFAULT false NOT NULL,
  "notify_on" text DEFAULT 'failure' NOT NULL,
  "config_encrypted" text NOT NULL,
  "config_preview" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "last_tested_at" timestamp with time zone,
  "last_test_status" text,
  "last_test_error" text,
  "created_by" uuid REFERENCES "public"."users"("id") ON DELETE SET NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "idx_integrations_type" ON "integrations" USING btree ("type");
CREATE INDEX IF NOT EXISTS "idx_integrations_enabled" ON "integrations" USING btree ("enabled");

CREATE TABLE IF NOT EXISTS "notification_deliveries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "run_id" uuid NOT NULL REFERENCES "public"."runs"("id") ON DELETE CASCADE,
  "integration_id" uuid REFERENCES "public"."integrations"("id") ON DELETE SET NULL,
  "channel_type" text NOT NULL,
  "channel_name" text NOT NULL,
  "status" text NOT NULL,
  "error" text,
  "delivered_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "idx_notification_deliveries_run_id" ON "notification_deliveries" USING btree ("run_id");
CREATE INDEX IF NOT EXISTS "idx_notification_deliveries_status" ON "notification_deliveries" USING btree ("status");

ALTER TABLE "scenarios" ADD COLUMN IF NOT EXISTS "severity" text DEFAULT 'medium' NOT NULL;
ALTER TABLE "scenarios" ADD COLUMN IF NOT EXISTS "steps_json" jsonb;
ALTER TABLE "scenarios" ADD COLUMN IF NOT EXISTS "validations_json" jsonb;
ALTER TABLE "scenarios" ADD COLUMN IF NOT EXISTS "notification_channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;
ALTER TABLE "scenarios" ADD COLUMN IF NOT EXISTS "notify_on" text DEFAULT 'failure' NOT NULL;

ALTER TABLE "schedules" ADD COLUMN IF NOT EXISTS "human_schedule" text;
ALTER TABLE "schedules" ADD COLUMN IF NOT EXISTS "notification_channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;
