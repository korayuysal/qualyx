# Qualyx Deployment

Production runs on the shared Hetzner server maskly-prod (with maskly, Lecture Studio and CommMaster) as the
compose project `qualyx` in `/opt/qualyx`: `web` (Next.js), `worker` (pg-boss + Playwright + Claude CLI), its own
Postgres `db`, and a nightly `backup`. The server's Caddy (maskly repo, `infra/Caddyfile`) serves
`https://app.qualyx.dev` (`DOMAIN`) and proxies to `qualyx-web`. pg-boss uses the same Postgres; no separate queue.
The `docs` service serves the docs site (`docs/`) at `docs.qualyx.dev`; it ships with every deploy.

## Continuous deployment

`.github/workflows/deploy.yml`: every merge to main is tested, shipped to `/opt/qualyx` (rsync), and
`deploy/scripts/deploy.sh` runs on the server: database dump (a failed dump stops the deploy), new migrations, rebuild,
restart; then a health check. Rollback: Actions -> Deploy -> Run workflow, and enter an older commit. Migrations only go
forward: to undo one, restore the pre-deploy dump from `/opt/qualyx/backups`
(`$C exec -T db pg_restore -U qualyx -d qualyx --clean --if-exists < backups/predeploy-<date>.dump`, web and worker
stopped).

## Settings

All secrets are in the vault (OpenBao on ctl-1, reachable only over Tailscale): client `products`, app `qualyx`. At boot and on
every deploy `vault-env-qualyx.service` fetches them into memory, `/run/qualyx/<service>/.env`. `settings.json` says which
service gets which setting: the web app has neither the database owner's password nor the backup key. If the vault is down, the
server starts from its last copy, encrypted for this machine.

The names are those in `.env.example`, except that `DATABASE_URL` (`postgres://qualyx_app:<password>@db:5432/qualyx`) replaces
`QUALYX_APP_DB_PASSWORD`, and `DOMAIN` is not needed.

Change a setting: put the whole set in the vault again (`vault.sh put products qualyx`, see workspace-os `infra/vault`), then

```bash
systemctl restart vault-env-qualyx && cd /opt/qualyx && docker compose -f deploy/docker-compose.yml restart web worker
```

The database login in `DATABASE_URL` is the exception: its password changes in the database too, so run
`bash /opt/qualyx/deploy/scripts/deploy.sh` instead. A new `POSTGRES_PASSWORD` must also be set in Postgres (`ALTER ROLE qualyx`).

Releases from before the vault need `deploy/.env`: before going back to one, recreate it from the vault.

After a reboot `qualyx.service` starts the containers once the settings are there.

Without a vault (self-hosting), the same names go in `deploy/.env`; `deploy.sh` splits them into `deploy/settings/`. Run it again
after a change.

## Migrations

`packages/core/drizzle/*.sql`, applied once each in name order, each in one transaction, recorded in the table
`schema_migrations`. `0000_baseline.sql` is the full schema (`drizzle-kit export`). For a schema change, edit
`src/db/schema.ts` and add the matching SQL as a new file that sorts after the existing ones.

Migrations run as the owner, `qualyx`. Web and worker sign in as `qualyx_app` (`scripts/app-role.sql`, rerun after
every deploy's migrations): it reads and writes rows but owns no table, so even a compromised app cannot turn off the
audit log's triggers or change audit rows. It owns only the job queue schemas (`pgboss`, `pgboss_v12`). Its password is the one
in `DATABASE_URL`; every deploy sets it. Backups still use `qualyx`.

## Server setup (once, done 2026-10-12)

- Settings in the vault (names in `.env.example`) and its client on the server: workspace-os `infra/vault/README.md`.
- DNS and Caddy: see [Domain](#domain-appqualyxdev).
- CD secrets: `software-factory/infra/cd/setup-deploy-secrets.sh korayuysal/qualyx root@91.98.196.67 https://app.qualyx.dev/login`.
- First user: register at `/register` with an invite code into the Default workspace, then make them a platform
  admin (can create workspaces and open all of them). On the server:
  `docker compose -f deploy/docker-compose.yml exec db psql -U qualyx -c "insert into invite_codes (code, workspace_id, role) values ('<code>', '00000000-0000-4000-8000-000000000001', 'admin')"`
  then, after they sign up: `... psql -U qualyx -c "update users set role = 'admin' where email = '<email>'"`.
  Everyone else gets invite codes from the Workspace page.
- Workspaces: everything belongs to one workspace; roles per workspace are admin, editor, runner, viewer.
- API keys: workspace admins create them on the Workspace page (API keys section). Each key works only in its
  workspace, with the role it was given; only its HMAC-SHA-512 (keyed with the server secret) is stored and it is shown once. Revoke a leaked key there:
  it stops at once. The server-wide `QUALYX_API_KEY` still works as a platform-admin key (it can pick any workspace
  with the `X-Qualyx-Workspace` header); once clients use workspace keys, remove it from the vault.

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

The worker runs the Claude CLI with `ANTHROPIC_API_KEY` (an Anthropic Console key; set a monthly
spend limit and an alert in the Console). Until it is set, test jobs fail at the Claude step. After setting or
rotating it: see [Settings](#settings).
The old login folder `deploy/claude-home` is no longer used: delete it on the server and sign that login out.

Claude gets only that key and a few basics (PATH, HOME, locale), no shell and no file access: it drives Chromium
through the Playwright MCP server, which is blocked from localhost, private networks and cloud metadata. The worker
container gets only the settings it reads, runs read-only without Linux capabilities. Threat model
and next steps: `SECURITY.md`.

## Operations

```bash
cd /opt/qualyx
C="docker compose -f deploy/docker-compose.yml"
$C ps; $C logs -f worker           # status, logs
$C exec db psql -U qualyx          # SQL
```

Limits so qualyx cannot starve the other apps: worker 2 CPUs / 3 GB, web 768 MB, db 512 MB.

## Backups

The `backup` service (`Dockerfile.backup`, `scripts/backup.sh`) runs once a day: `pg_dump`, encrypted with
AES-256 (`openssl enc`, key from `BACKUP_PASSPHRASE`), kept 14 days in the `backups` volume and copied to the
Cloudflare R2 bucket in `S3_BUCKET` (rclone). Without the four `S3_*` settings it still backs up locally and logs
`skipping off-site upload` every night. Without `BACKUP_PASSPHRASE` it refuses to run. A failure logs
`BACKUP FAILED` and pings `BACKUP_HEARTBEAT_URL/fail`; the next try is 24 hours later. Run one now:
`$C exec backup backup.sh`. Old objects in R2 are removed by the bucket's lifecycle rule (below), not by the script.

`BACKUP_PASSPHRASE` is the only key: keep a copy outside the vault, in 1Password. Without it no backup can be read.

R2 setup (once): Cloudflare -> R2 -> create bucket `qualyx-backups` (location hint: Europe); Settings -> Object
lifecycle rules -> delete objects after 30 days. R2 -> Manage API tokens -> create a token with Object Read & Write
on that bucket only. Put the account endpoint (`https://<account id>.r2.cloudflarestorage.com`), bucket, access key
ID and secret in the vault and run `systemctl restart vault-env-qualyx`: the next backup uses them.

### Restore drill (every quarter, and after changing backups)

Restores the newest R2 backup into a scratch database next to the live one, checks it, and drops it.

```bash
cd /opt/qualyx
C="docker compose -f deploy/docker-compose.yml"
$C exec db createdb -U qualyx qualyx_restore_drill
$C run --rm --entrypoint restore.sh backup latest qualyx_restore_drill   # or a local file: /backups/qualyx-....dump.enc
for db in qualyx qualyx_restore_drill; do
  $C exec db psql -U qualyx -d $db -tAc "select (select count(*) from runs), (select max(started_at) from runs), (select count(*) from audit_events)"
done   # the drill's numbers match the live ones up to the backup time
$C exec db dropdb -U qualyx qualyx_restore_drill
```

Note the date in the drill log. If it fails, fix backups before anything else.

Real restore after losing the server: set up the server as above, run
`deploy/scripts/deploy.sh` once (creates the database, the `qualyx_app` login and the containers), then
`$C stop web worker`,
`$C run --rm -e RESTORE_INTO_LIVE=yes --entrypoint restore.sh backup latest qualyx`, and `$C start web worker`.
`restore.sh` refuses to overwrite the live database without `RESTORE_INTO_LIVE=yes`.

## Monitoring

Three checks, all alerting by email and Telegram:

1. **Worker heartbeat (dead-man's switch).** healthchecks.io (free): create a check `qualyx-worker`, period 1 minute,
   grace 5 minutes. Put its ping URL in the vault as `HEARTBEAT_URL` ([Settings](#settings)). The worker GETs it
   every minute while it is healthy (database answers and its per-minute schedule tick ran in the last 3 minutes).
   If the worker dies, hangs or loses the database, the pings stop and healthchecks.io alerts.
2. **Backups.** A second check `qualyx-backup`, period 1 day, grace 2 hours; its URL in the vault as
   `BACKUP_HEARTBEAT_URL`. A failed backup alerts at once (`/fail`), a missing one after the grace time.
3. **Uptime.** UptimeRobot or Better Stack (free): a keyword monitor on `https://app.qualyx.dev/api/health`, every
   5 minutes, alert when the keyword `"status":"ok"` is missing. `/api/health` is public and holds no secrets:
   `503` with `db: disconnected` when the database is down; `200` with `status: degraded` and `queue.status`
   `stalled` (no worker tick for 3 minutes) or `unknown` when the queue is not being worked; else `status: ok`, the
   last tick time and the number of waiting and active runs.

Alerts: in healthchecks.io, Integrations -> Email (on by default) and Telegram (follow the link to the bot, then
pick the chat). In UptimeRobot, My Settings -> Alert contacts -> add email and Telegram, and attach them to the monitor.

## Domain: app.qualyx.dev

Everything runs on this server behind its Caddy:

| Host | Serves |
|------|--------|
| `app.qualyx.dev` | the app (`DOMAIN`, default in `docker-compose.yml`), container `qualyx-web` |
| `docs.qualyx.dev` | the docs site, container `qualyx-docs` |
| `qualyx.dev`, `www.qualyx.dev` | permanent redirect to `docs.qualyx.dev` (its front page is the landing page) |
| `qualyx.korayuysal.com` | permanent redirect to `app.qualyx.dev` |

Steps for the owner:

1. **Cloudflare DNS** (zone `qualyx.dev`):

   | Type  | Name   | Content                          | Proxy status |
   |-------|--------|----------------------------------|--------------|
   | A     | `app`  | `91.98.196.67`                   | Proxied      |
   | A     | `docs` | `91.98.196.67`                   | Proxied      |
   | A     | `@`    | `91.98.196.67`                   | Proxied      |
   | A     | `www`  | `91.98.196.67`                   | Proxied      |

   Add matching AAAA records with the server's IPv6 if Caddy listens on it.

   Proxied (orange cloud) needs two things, or it breaks:
   - SSL/TLS mode "Full (strict)". Caddy keeps its own Let's Encrypt certificates, renewed over HTTP through Cloudflare.
   - The Caddy settings in step 2, before the proxy goes on. Without them the audit log (right-most
     `X-Forwarded-For`) records a Cloudflare IP instead of the client's.

   Cloudflare cuts a response that stays silent for about 100 seconds. The live run stream sends an event every 2 seconds.
2. **Caddy** (maskly repo, `infra/Caddyfile`): add these, then reload Caddy:

   ```caddyfile
   # In the global options block at the top of the file:
   servers {
   	trusted_proxies static <every range from https://www.cloudflare.com/ips/>
   	client_ip_headers CF-Connecting-IP
   }

   app.qualyx.dev {
   	encode zstd gzip
   	reverse_proxy qualyx-web:3000 {
   		header_up X-Forwarded-For {client_ip}
   	}
   }

   docs.qualyx.dev {
   	reverse_proxy qualyx-docs:8080
   }

   qualyx.dev, www.qualyx.dev {
   	redir https://docs.qualyx.dev{uri} permanent
   }

   qualyx.korayuysal.com {
   	redir https://app.qualyx.dev{uri} permanent
   }
   ```

   Keep the `qualyx.korayuysal.com` DNS record while the redirect is wanted (some months), then delete both.
3. **This server:** `app.qualyx.dev` is the default of `DOMAIN` in `docker-compose.yml`; deploy. Everyone signs in again (cookies belong to the old host).
4. **Elsewhere:** GitHub repo variable `HEALTH_URL` -> `https://app.qualyx.dev/login` (or rerun
   `setup-deploy-secrets.sh` as above); with SSO, register `https://app.qualyx.dev/api/auth/callback/oidc` at the
   provider; uptime monitor on the new URL; webhooks or bookmarks that point at the old host keep working through
   the redirect only for GET requests, so update API clients and MCP configs to the new host.
