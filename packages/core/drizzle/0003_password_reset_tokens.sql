-- Migration 0003: one-time password reset tokens (only the SHA-256 hash of each token is stored),
-- and users.password_changed_at so a reset ends existing sessions.

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "password_changed_at" timestamptz;

CREATE TABLE IF NOT EXISTS "password_reset_tokens" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "token_hash" text NOT NULL UNIQUE,
  "expires_at" timestamptz NOT NULL,
  "used_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "idx_password_reset_tokens_user_id" ON "password_reset_tokens" ("user_id");
