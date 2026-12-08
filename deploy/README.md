# Qualyx Deployment

Production runs on the shared Hetzner server maskly-prod (with maskly, Lecture Studio and CommMaster) as the
compose project `qualyx` in `/opt/qualyx`: `web` (Next.js), `worker` (pg-boss + Playwright + Claude CLI), its own
Postgres `db`, and a nightly `backup`. The server's Caddy (maskly repo, `infra/Caddyfile`) serves
`https://qualyx.korayuysal.com` and proxies to `qualyx-web`. pg-boss uses the same Postgres; no separate queue.

## Continuous deployment

`.github/workflows/deploy.yml`: every merge to main is tested, shipped to `/opt/qualyx` (rsync), and
`deploy/scripts/deploy.sh` runs on the server: database dump (a failed dump stops the deploy), new migrations, rebuild,
restart; then a health check. Rollback: Actions -> Deploy -> Run workflow, and enter an older commit. Migrations only go
forward: to undo one, restore a dump from `/opt/qualyx/backups`.

## Migrations

`packages/core/drizzle/*.sql`, applied once each in name order, each in one transaction, recorded in the table
`schema_migrations`. `0000_baseline.sql` is the full schema (`drizzle-kit export`). For a schema change, edit
`src/db/schema.ts` and add the matching SQL as a new file that sorts after the existing ones.

Migrations run as the owner, `qualyx`. Web and worker sign in as `qualyx_app` (`scripts/app-role.sql`, rerun after
every deploy's migrations): it reads and writes rows but owns no table, so even a compromised app cannot turn off the
audit log's triggers or change audit rows. It owns only the `pgboss` schema. Its password, `QUALYX_APP_DB_PASSWORD`,
is generated into `deploy/.env` on the first deploy that needs it: copy it to 1Password. Backups still use `qualyx`.

## Server setup (once, done 2026-10-12)

- `deploy/.env` (`chmod 600`, copy in 1Password: `qualyx-prod-env`), see `.env.example`.
- DNS `qualyx.korayuysal.com` -> the server, DNS only; site block in the maskly repo's `infra/Caddyfile`.
- CD secrets: `software-factory/infra/cd/setup-deploy-secrets.sh korayuysal/qualyx root@91.98.196.67 https://qualyx.korayuysal.com/login`.
- First user: register at `/register` with an invite code into the Default workspace, then make them a platform
  admin (can create workspaces and open all of them). On the server:
  `docker compose --env-file deploy/.env -f deploy/docker-compose.yml exec db psql -U qualyx -c "insert into invite_codes (code, workspace_id, role) values ('<code>', '00000000-0000-4000-8000-000000000001', 'admin')"`
  then, after they sign up: `... psql -U qualyx -c "update users set role = 'admin' where email = '<email>'"`.
  Everyone else gets invite codes from the Workspace page.
- Workspaces: everything belongs to one workspace; roles per workspace are admin, editor, runner, viewer.
- API keys: workspace admins create them on the Workspace page (API keys section). Each key works only in its
  workspace, with the role it was given; only its HMAC-SHA-512 (keyed with the server secret) is stored and it is shown once. Revoke a leaked key there:
  it stops at once. The server-wide `QUALYX_API_KEY` still works as a platform-admin key (it can pick any workspace
  with the `X-Qualyx-Workspace` header); once clients use workspace keys, remove it from `deploy/.env`.

- Run limits: each workspace may start 50 runs per 24 hours, run 2 at once and spend $20 a month (defaults; a
  platform admin changes them on the Workspace page). `QUALYX_MONTHLY_BUDGET_USD` caps all workspaces together:
  keep it under the Anthropic key's spend limit. Over a limit the API answers 429 with `Retry-After`; a scheduled run
  over a limit is skipped and logged as `schedule.skip`. Workspace API keys are also limited to 120 requests a minute.

- Audit log (Audit log page, workspace admins; `GET /api/audit`, `?format=csv` to export): every change, run,
  sign-up, sign-in and failed sign-in to an existing account, with who, when and the client IP (the right-most
  `X-Forwarded-For` entry, which Caddy sets). Kept 365 days; the worker
  deletes older events daily, and the database refuses to change or delete newer ones. Platform admins see sign-ins
  with "Accounts" scope (`?scope=platform`).

- Single sign-on (OIDC): set `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` (see `.env.example`) and register
  the redirect URI `https://<DOMAIN>/api/auth/callback/oidc`. The login page then shows "Sign in with ...". The
  email and `email_verified` come from the ID token, or from the provider's userinfo endpoint when the ID token has no
  email. SSO is refused for emails the provider does not mark verified,
  unless it never sends the claim and `OIDC_TRUST_EMAIL=true`. A first SSO sign-in takes over the existing user with
  that email (removing their password and ending their sessions) or creates a user without a password, who joins with
  an invite code or `OIDC_DEFAULT_WORKSPACE`. SSO sessions last `OIDC_SESSION_HOURS` (12). Accounts are keyed by
  issuer and subject: changing `OIDC_ISSUER` means everyone links again by email. Keep password sign-in on until an
  admin has signed in through SSO once, then set `QUALYX_PASSWORD_LOGIN=off` to require SSO (it is ignored while SSO
  is not configured). To undo, remove that line and restart web.

- Password reset ("Forgot password?" on the login page) sends through the enabled Email integration
  (Integrations page of the Default workspace; the default one if there are several). Links expire after 30 minutes.
  Provider SMTP or Cloudflare Email Sending (account ID + API token with Email Sending permission; the from
  domain must be set up for sending; the Workers Free plan only delivers to verified addresses).

## Claude credentials for the worker

The worker runs the Claude CLI with `ANTHROPIC_API_KEY` from `deploy/.env` (an Anthropic Console key; set a monthly
spend limit and an alert in the Console). Until it is set, test jobs fail at the Claude step. After setting or
rotating it: `docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d worker`.
The old login folder `deploy/claude-home` is no longer used: delete it on the server and sign that login out.

Claude gets only that key and a few basics (PATH, HOME, locale), no shell and no file access: it drives Chromium
through the Playwright MCP server, which is blocked from localhost, private networks and cloud metadata. The worker
container gets only the variables it reads (not `env_file`), runs read-only without Linux capabilities. Threat model
and next steps: `SECURITY.md`.

## Operations

```bash
cd /opt/qualyx
C="docker compose --env-file deploy/.env -f deploy/docker-compose.yml"
$C ps; $C logs -f worker           # status, logs
$C exec db psql -U qualyx          # SQL
```

Limits so qualyx cannot starve the other apps: worker 2 CPUs / 3 GB, web 768 MB, db 512 MB.
