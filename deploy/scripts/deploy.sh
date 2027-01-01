#!/usr/bin/env bash
# Runs on the server (CD calls it after shipping the tested code to /opt/qualyx):
# build the images, dump the database, apply new migrations, then restart everything.
set -euo pipefail
cd "${APP_DIR:-/opt/qualyx}"
if [ -e /etc/systemd/system/vault-env-qualyx.service ]; then
  export SETTINGS_DIR=/run/qualyx
  # The newest settings from the vault, in memory. If that fails, nothing changes, also not for the next reboot.
  P=/etc/vault-env/qualyx-parts.json; cp $P $P.old; cp deploy/settings.json $P
  systemctl restart vault-env-qualyx.service || { mv $P.old $P; echo "no settings from the vault: journalctl -u vault-env-qualyx"; exit 1; }
  # After a reboot Docker may be ready before the settings are, and it does not retry a container whose folder is missing.
  cat > /etc/systemd/system/qualyx.service <<U
[Unit]
Description=Qualyx, once its settings are in memory
Requires=docker.service
Wants=vault-env-qualyx.service
After=docker.service vault-env-qualyx.service
[Service]
Type=oneshot
RemainAfterExit=yes
# Only the containers that are there: a release that broke halfway must not go live by a reboot, nor a leftover restore run again.
ExecStart=/bin/sh -c 'docker start \$\$(docker ps -aq --filter label=com.docker.compose.project=qualyx --filter label=com.docker.compose.oneoff=False)'
Restart=on-failure
RestartSec=60
[Install]
WantedBy=multi-user.target
U
  systemctl daemon-reload; systemctl enable qualyx.service
else
  test -f deploy/.env || { echo "deploy/.env is missing, see deploy/.env.example"; exit 1; }
  # The app's own database password is made once and kept in deploy/.env.
  if ! grep -q '^QUALYX_APP_DB_PASSWORD=[^[:space:]#]' deploy/.env; then
    (umask 077; sed '/^QUALYX_APP_DB_PASSWORD=/d' deploy/.env > deploy/.env.new)
    printf "\nQUALYX_APP_DB_PASSWORD=%s\n" "$(openssl rand -hex 24)" >> deploy/.env.new
    mv deploy/.env.new deploy/.env
  fi
  grep -q '^SETTINGS_DIR=' deploy/.env || printf '\nSETTINGS_DIR=./settings\n' >> deploy/.env
  docker run --rm --network none -v "$PWD/deploy:/deploy" node:26.14.0-bookworm-slim node /deploy/scripts/split-env.mjs /deploy
fi
mkdir -p backups
C="docker compose -f deploy/docker-compose.yml"
SQL="$C exec -T db psql -U qualyx -d qualyx -v ON_ERROR_STOP=1 -qtA"

# First, so a failed build or download changes nothing. --pull: fresh base images, for their security fixes.
$C build --pull

# The app's own login, which owns no tables (app-role.sql). Its password is the one in the app's DATABASE_URL.
# Read through the container, which may read the file when this user may not.
APP_DB_PASSWORD=$($C run --rm --no-deps -T --entrypoint node web --env-file=/run/settings/.env \
  -p 'try { decodeURIComponent(new URL(process.env.DATABASE_URL).password) } catch { "" }')  # an error would print the password
[ -n "$APP_DB_PASSWORD" ] || { echo "DATABASE_URL must be postgres://qualyx_app:<password>@db:5432/qualyx"; exit 1; }

if [ -n "$($C ps -q db)" ]; then  # a failed dump stops the deploy: migrations may change data
  $C exec -T db pg_dump -U qualyx -Fc qualyx > "backups/predeploy-$(date +%F-%H%M).dump"
  find backups -name 'predeploy-*' -mtime +14 -delete
  echo "pre-deploy dump ok"
fi

$C up -d --wait db
# Each packages/core/drizzle file runs once, in name order, in its own transaction.
$SQL -c "create table if not exists schema_migrations (name text primary key, applied_at timestamptz default now())"
for f in packages/core/drizzle/*.sql; do
  name=$(basename "$f" .sql)
  [ "$($SQL -c "select 1 from schema_migrations where name = '$name'")" = 1 ] && continue
  echo "applying $name"
  { cat "$f"; echo; echo "insert into schema_migrations (name) values ('$name');"; } \
    | $C exec -T db psql -U qualyx -d qualyx -v ON_ERROR_STOP=1 -q -1
done

{ echo "set qualyx.app_password = '${APP_DB_PASSWORD//\'/\'\'}';"; cat deploy/scripts/app-role.sql; } \
  | $C exec -T db psql -U qualyx -d qualyx -v ON_ERROR_STOP=1 -q -1
echo "app role ok"

$C up -d --wait --remove-orphans
# Compose does not see changed settings: restart what started before its file changed. Not the others, a restart stops running tests.
for s in web worker; do  # backup.sh reads its settings on every run
  changed=$($C exec -T "$s" stat -c %Y /run/settings/.env || echo 0)
  started=$(date -d "$(docker inspect -f '{{.State.StartedAt}}' "$($C ps -q "$s")")" +%s)
  if [ "$changed" -ge "$started" ]; then echo "new settings: restarting $s"; $C restart "$s"; fi
done
docker image prune -f >/dev/null
$C ps
