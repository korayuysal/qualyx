-- Migration 0007: single sign-on (OIDC). A user signed up through SSO has no password; each SSO account is linked to
-- one user by the identity provider's subject, which, unlike the email, never changes.

ALTER TABLE "users" ALTER COLUMN "password_hash" DROP NOT NULL;

CREATE TABLE IF NOT EXISTS "user_identities" (
  "provider" text NOT NULL,
  "subject" text NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "email" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_login_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("provider", "subject")
);
CREATE INDEX IF NOT EXISTS "idx_user_identities_user_id" ON "user_identities" ("user_id");
