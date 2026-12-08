-- Migration 0008: API keys per workspace, each with a role. Only the SHA-256 of a key is stored; the key itself is
-- shown once when it is created. Revoked keys are kept (revoked_at) so the audit log can still name them.

CREATE TABLE IF NOT EXISTS "api_keys" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "prefix" text NOT NULL,
  "key_hash" text NOT NULL UNIQUE,
  "role" text NOT NULL,
  "created_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_used_at" timestamp with time zone,
  "expires_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  CONSTRAINT "api_keys_role_check" CHECK ("role" IN ('admin', 'editor', 'runner', 'viewer'))
);
CREATE INDEX IF NOT EXISTS "idx_api_keys_workspace_id" ON "api_keys" ("workspace_id");
