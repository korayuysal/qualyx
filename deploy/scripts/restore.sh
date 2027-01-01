#!/bin/sh
# Restore a backup made by backup.sh into an existing database.
#   restore.sh <backup> <database>
# <backup>: a local file, the name of an object under S3_PREFIX in the bucket, or "latest" (newest in the bucket).
# Restoring into the live database (PGDATABASE, qualyx) also needs RESTORE_INTO_LIVE=yes: stop web and worker first.
# Env: as backup.sh (PG*, BACKUP_PASSPHRASE, S3_*).
set -eu

# The container's settings (docker-compose.yml). Read here, so that `docker compose exec backup backup.sh` has them too.
SETTINGS_FILE=${SETTINGS_FILE:-/run/settings/.env}
if [ -r "$SETTINGS_FILE" ]; then
  set -a; . "$SETTINGS_FILE"; set +a
  export PGPASSWORD="${POSTGRES_PASSWORD:-${PGPASSWORD:-}}"
fi

[ $# -eq 2 ] || { echo "usage: restore.sh <file | object name | latest> <database>" >&2; exit 64; }
source=$1
target=$2
S3_PREFIX=${S3_PREFIX:-qualyx}

log() { echo "[restore] $*"; }

[ -n "${BACKUP_PASSPHRASE:-}" ] || { log "BACKUP_PASSPHRASE is not set"; exit 2; }
if [ "$target" = "${PGDATABASE:-qualyx}" ] && [ "${RESTORE_INTO_LIVE:-}" != yes ]; then
  log "refusing to overwrite the live database $target; set RESTORE_INTO_LIVE=yes after stopping web and worker"
  exit 2
fi

rclone_s3() {
  RCLONE_S3_PROVIDER=${S3_PROVIDER:-Cloudflare} RCLONE_S3_ENDPOINT=$S3_ENDPOINT RCLONE_S3_REGION=${S3_REGION:-auto} \
    RCLONE_S3_ACCESS_KEY_ID=$S3_ACCESS_KEY_ID RCLONE_S3_SECRET_ACCESS_KEY=$S3_SECRET_ACCESS_KEY \
    rclone "$@"
}

umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

if [ -f "$source" ]; then
  encrypted=$source
else
  if [ -z "${S3_ENDPOINT:-}" ] || [ -z "${S3_BUCKET:-}" ] || [ -z "${S3_ACCESS_KEY_ID:-}" ] || [ -z "${S3_SECRET_ACCESS_KEY:-}" ]; then
    log "S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are needed to download $source"
    exit 2
  fi
  if [ "$source" = latest ]; then
    # Names carry a UTC timestamp, so the newest sorts last.
    rclone_s3 lsf --files-only --include 'qualyx-*.dump.enc' ":s3:$S3_BUCKET/$S3_PREFIX/" > "$work/list"
    source=$(sort "$work/list" | tail -n 1)
    [ -n "$source" ] || { log "no backups in $S3_BUCKET/$S3_PREFIX"; exit 1; }
  fi
  encrypted="$work/$(basename "$source")"
  rclone_s3 copyto ":s3:$S3_BUCKET/$S3_PREFIX/$(basename "$source")" "$encrypted"
  log "downloaded $source"
fi

openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:BACKUP_PASSPHRASE -in "$encrypted" -out "$work/db.dump" \
  || { log "decryption failed: wrong BACKUP_PASSPHRASE or a damaged file"; exit 1; }
pg_restore --clean --if-exists --exit-on-error -d "$target" "$work/db.dump"
log "restored $source into $target"
