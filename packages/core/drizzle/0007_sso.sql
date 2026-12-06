-- Migration 0007: single sign-on (OIDC). A user signed up through SSO has no password; each SSO account is linked to
-- one user by the provider's issuer URL and subject, which, unlike the email, never change. Keying on the issuer means
-- pointing OIDC_ISSUER at another provider can never sign someone in as an old account with the same subject.

ALTER TABLE "users" ALTER COLUMN "password_hash" DROP NOT NULL;

CREATE TABLE IF NOT EXISTS "user_identities" (
  "provider" text NOT NULL, -- the issuer URL
  "subject" text NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "email" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_login_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("provider", "subject")
);
-- One identity per user and provider.
CREATE UNIQUE INDEX IF NOT EXISTS "idx_user_identities_provider_user" ON "user_identities" ("provider", "user_id");
