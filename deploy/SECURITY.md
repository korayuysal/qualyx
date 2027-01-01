# Worker security

## Threat model

The worker runs an AI agent (Claude Code) that opens URLs users type in and reads whatever those pages, emails and
SMS say. Any page can try to talk the agent into doing something else (prompt injection). Assume it will succeed
sometimes. What the agent can reach is what an attacker can reach:

- **Secrets in its environment**: database URL with password, `AUTH_SECRET` (signs sessions, decrypts stored
  integrations), API keys.
- **Tools**: a shell or file access means reading files, running code and sending data anywhere.
- **The network**: Postgres (`db`), `web`, cloud metadata (169.254.169.254), and the other apps on the shared server.
- **Money**: every run spends Anthropic credit.

## Fixed on this branch

- Claude gets an allowlisted environment (PATH, HOME, locale, `ANTHROPIC_API_KEY`, proxy, Playwright browser path)
  plus the test inbox key when a run needs it. Never the database URL or `AUTH_SECRET`.
- No built-in tools at all (no Bash, Read, Write, WebFetch, sub-agents). Only vetted browser tools of a pinned
  `@playwright/mcp` (no file upload, no run-code), plus a two-tool Mailosaur reader that keeps its key to itself.
  `--permission-mode dontAsk` instead of `--dangerously-skip-permissions`: anything not allowed is refused.
- The browser is blocked from localhost, private ranges, link-local/metadata and the compose service names.
  This is defence in depth, not a boundary: DNS names that resolve to private addresses get through.
- Scenario YAML no longer fills `${VAR}` from the worker's environment (it could print `${AUTH_SECRET}` into a prompt).
- Worker container: only the settings it reads (`settings.json`), mounted from memory; read-only image, scratch space in tmpfs,
  `cap_drop: ALL`, `no-new-privileges`, `pids_limit`; not on the shared `infra` network.
- Claude uses a Console API key (with a spend limit) instead of a mounted personal login; cost per test and per run is
  in each run's result JSON (`costUsd`).

## Still open: next steps, in order

1. **Rotate everything the old worker exposed to the agent**, right after this ships: `AUTH_SECRET` (re-encrypt
   stored integrations first, or set `QUALYX_ENCRYPTION_KEY` to the old value before changing it; everyone signs in
   again), `POSTGRES_PASSWORD` (`ALTER ROLE ... PASSWORD ...`) and the one in `DATABASE_URL` (a deploy sets it), `QUALYX_API_KEY`,
   `OIDC_CLIENT_SECRET`, Jira/Figma/Slack tokens, and sign out the old Claude login (`deploy/claude-home`, then delete
   it). Assume they were read.
2. **Spend limit and alerts** in the Anthropic Console for the worker's key (monthly limit $100, email alert at 50%
   and 80%). Use a key only the worker has.
3. **Egress firewall on the host** (the real network boundary). Drop traffic from the worker's Docker network to
   private ranges except Postgres:

   ```bash
   NET=$(docker network inspect qualyx_default -f '{{(index .IPAM.Config 0).Subnet}}')
   WORKER=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' qualyx-worker-1)
   DB=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' qualyx-db-1)
   nft add table inet qualyx
   nft add chain inet qualyx fwd '{ type filter hook forward priority -10; }'
   nft add rule inet qualyx fwd ip saddr $WORKER ip daddr $DB tcp dport 5432 accept
   nft add rule inet qualyx fwd ip saddr $WORKER ip daddr '{ 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16, 100.64.0.0/10, 127.0.0.0/8 }' drop
   nft add chain inet qualyx in '{ type filter hook input priority -10; }'
   nft add rule inet qualyx in ip saddr $WORKER ip daddr != $DB drop   # no host services (Caddy, sshd, Docker API)
   ```

   Give the worker a fixed address (`ipv4_address` in compose) so the rules survive restarts, and persist them in
   `/etc/nftables.conf`. Check from inside: `docker compose exec worker node -e "fetch('http://169.254.169.254').then(()=>console.log('OPEN'),()=>console.log('blocked'))"`.
4. **Move the worker to its own small VM** (e.g. Hetzner CX22), away from maskly, Lecture Studio and CommMaster. It
   reaches Postgres over a private network or WireGuard with a login that can only touch runs and results. Then a
   compromised worker loses one VM, not the shared server.
5. **Give the worker its own database login** with only the tables it writes (runs, test_results,
   notification_deliveries, pgboss_v12), and its own key for stored integrations instead of `AUTH_SECRET`.
6. **One container per run**, later: the worker starts a short-lived container (no database access, only the run's
   screenshot folder and the API key) and throws it away afterwards, so one run cannot leave anything for the next.
7. **Per-run budget**: done per test: `QUALYX_MAX_TEST_BUDGET_USD` is passed to Claude as `--max-budget-usd` (a soft
   cap, checked between turns) and a budget stop is not retried. Still open: stop runs over a workspace limit (the
   cost is stored now).
