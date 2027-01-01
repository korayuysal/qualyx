#!/bin/sh
# One database backup: pg_dump, encrypt, keep BACKUP_KEEP_DAYS here, and copy off the server to S3-compatible
# storage (Cloudflare R2). Exits non-zero on any failure. The backup service runs it nightly (docker-compose.yml).
#
# Env: PGHOST, PGUSER, PGPASSWORD, PGDATABASE (libpq), BACKUP_PASSPHRASE (required),
#      BACKUP_DIR (/backups), BACKUP_KEEP_DAYS (14), BACKUP_HEARTBEAT_URL (optional, e.g. healthchecks.io),
#      S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY (all four, or no upload),
#      S3_PREFIX (qualyx), S3_PROVIDER (Cloudflare), S3_REGION (auto).
set -eu

# The container's settings (docker-compose.yml). Read here, so that `docker compose exec backup backup.sh` has them too.
SETTINGS_FILE=${SETTINGS_FILE:-/run/settings/.env}
if [ -r "$SETTINGS_FILE" ]; then
  set -a; . "$SETTINGS_FILE"; set +a
  export PGPASSWORD="${POSTGRES_PASSWORD:-${PGPASSWORD:-}}"
fi

BACKUP_DIR=${BACKUP_DIR:-/backups}
BACKUP_KEEP_DAYS=${BACKUP_KEEP_DAYS:-14}
S3_PREFIX=${S3_PREFIX:-qualyx}

log() { echo "[backup] $*"; }

# healthchecks.io style: the URL on success, URL/fail on failure. A failed ping never fails the backup.
ping_heartbeat() {
  [ -n "${BACKUP_HEARTBEAT_URL:-}" ] || return 0
  wget -q -T 10 -O /dev/null "$BACKUP_HEARTBEAT_URL$1" || log "heartbeat ping failed"
}

work=
finish() {
  status=$?
  [ -n "$work" ] && rm -rf "$work"
  if [ "$status" -ne 0 ]; then
    log "BACKUP FAILED (exit $status)"
    ping_heartbeat /fail
  fi
  exit "$status"
}
trap finish EXIT

[ -n "${BACKUP_PASSPHRASE:-}" ] || { log "BACKUP_PASSPHRASE is not set: refusing to write an unencrypted backup"; exit 2; }

mkdir -p "$BACKUP_DIR"
umask 077
work=$(mktemp -d "$BACKUP_DIR/.work.XXXXXX")
name="qualyx-$(date -u +%Y-%m-%dT%H%M%SZ).dump.enc"

pg_dump -Fc -f "$work/db.dump"
openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:BACKUP_PASSPHRASE -in "$work/db.dump" -out "$work/$name"
mv "$work/$name" "$BACKUP_DIR/$name"
log "dumped and encrypted $BACKUP_DIR/$name"

if [ -n "${S3_ENDPOINT:-}" ] && [ -n "${S3_BUCKET:-}" ] && [ -n "${S3_ACCESS_KEY_ID:-}" ] && [ -n "${S3_SECRET_ACCESS_KEY:-}" ]; then
  # rclone reads backend options from RCLONE_S3_* (no config file). The token may only write objects, so do not
  # let rclone try to create the bucket.
  RCLONE_S3_PROVIDER=${S3_PROVIDER:-Cloudflare} RCLONE_S3_ENDPOINT=$S3_ENDPOINT RCLONE_S3_REGION=${S3_REGION:-auto} \
    RCLONE_S3_ACCESS_KEY_ID=$S3_ACCESS_KEY_ID RCLONE_S3_SECRET_ACCESS_KEY=$S3_SECRET_ACCESS_KEY \
    RCLONE_S3_NO_CHECK_BUCKET=true \
    rclone copyto "$BACKUP_DIR/$name" ":s3:$S3_BUCKET/$S3_PREFIX/$name"
  log "uploaded to $S3_BUCKET/$S3_PREFIX/$name"
else
  log "S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID or S3_SECRET_ACCESS_KEY not set: skipping off-site upload, the backup is only on this server"
fi

find "$BACKUP_DIR" -maxdepth 1 -name 'qualyx-*.dump*' -mtime "+$BACKUP_KEEP_DAYS" -exec rm -f {} +
log "backup ok $name"
ping_heartbeat ""
