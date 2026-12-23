#!/usr/bin/env bash
# ADR 0115: a database dump before every deploy. Run by the deploy job as the deploy user, before `docker compose pull`.
# Any failure exits non-zero, and the deploy stops before the new image (and its migrations) can start.
#
#   deploy/pre-deploy-backup.sh <commit sha>
#
# Writes /opt/portal/backups/pre-deploy-<sha>.dump (pg_dump custom format, mode 600) and keeps the newest $KEEP.
set -euo pipefail

SHA="${1:?usage: pre-deploy-backup.sh <commit sha>}"
DB_CONTAINER="${DB_CONTAINER:-portal-db}"
APP_CONTAINER="${APP_CONTAINER:-portal-backend}"
BACKUP_DIR="${BACKUP_DIR:-/opt/portal/backups}"
KEEP="${KEEP:-20}"
MIN_FREE_MB="${MIN_FREE_MB:-2048}"

fail() { echo "pre-deploy backup FAILED: $*" >&2; exit 1; }

docker inspect -f '{{.State.Running}}' "$DB_CONTAINER" 2>/dev/null | grep -qx true || fail "$DB_CONTAINER is not running"

umask 077
mkdir -p "$BACKUP_DIR" || fail "cannot create $BACKUP_DIR (it must belong to the deploy user)"
[ -w "$BACKUP_DIR" ] || fail "$BACKUP_DIR is not writable by $(id -un)"

free_mb=$(df -Pk "$BACKUP_DIR" | awk 'NR==2 {print int($4 / 1024)}')  # -k is POSIX; some servers' df has no -m
[ "${free_mb:-0}" -ge "$MIN_FREE_MB" ] || fail "only ${free_mb} MB free in $BACKUP_DIR (need $MIN_FREE_MB)"

# The database the API really uses: the name from the running API's DATABASE_URL (only the name is read, never the
# password). Before the first deploy there is no API container, so POSTGRES_DB of the database container is used.
db_name=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$APP_CONTAINER" 2>/dev/null \
  | sed -n 's|^DATABASE_URL=.*/\([^/?]*\)\(?.*\)\{0,1\}$|\1|p' | head -n1 || true)
if [ -z "$db_name" ]; then
  db_name=$(docker exec "$DB_CONTAINER" sh -c 'printf %s "${POSTGRES_DB:-postgres}"')
fi
[ -n "$db_name" ] || fail "could not find the database name"

out="$BACKUP_DIR/pre-deploy-$SHA.dump"
part="$out.part"
rm -f "$part"
trap 'rm -f "$part"' EXIT

echo "pre-deploy backup: dumping database '$db_name' to $out"
start=$(date +%s)
# Inside the database container over its local socket, as POSTGRES_USER: no password passes through this script.
docker exec -e PGDB="$db_name" "$DB_CONTAINER" sh -c 'pg_dump -U "${POSTGRES_USER:-postgres}" -d "$PGDB" -Fc --no-owner' > "$part" \
  || fail "pg_dump returned an error"

[ -s "$part" ] || fail "the dump is empty"
# A dump that pg_restore cannot list is not a backup.
docker exec -i "$DB_CONTAINER" pg_restore --list < "$part" > /dev/null || fail "pg_restore cannot read the dump"
tables=$(docker exec -i "$DB_CONTAINER" pg_restore --list < "$part" | grep -c ' TABLE DATA ' || true)
[ "${tables:-0}" -gt 0 ] || fail "the dump has no table data"

# 82 empty tables alone dump to well over 10 KB, so a smaller file is not a real dump.
bytes=$(wc -c < "$part" | tr -d ' ')
[ "${bytes:-0}" -ge "${MIN_DUMP_BYTES:-10240}" ] || fail "the dump is only ${bytes} bytes"
live=$(docker exec -e PGDB="$db_name" "$DB_CONTAINER" sh -c \
  'psql -U "${POSTGRES_USER:-postgres}" -d "$PGDB" -tAc "SELECT pg_size_pretty(pg_database_size(current_database()))"' 2>/dev/null || echo '?')

mv "$part" "$out"
trap - EXIT
chmod 600 "$out"
echo "pre-deploy backup: ok, $bytes bytes ($(awk -v b="$bytes" 'BEGIN {printf "%.1f MB", b / 1048576}')), database $live on disk, $tables tables, $(( $(date +%s) - start )) s"

# Keep the newest $KEEP pre-deploy dumps; the nightly off-server backup is separate.
ls -1t "$BACKUP_DIR"/pre-deploy-*.dump 2>/dev/null | tail -n +"$((KEEP + 1))" | while read -r old; do
  rm -f -- "$old"
  echo "pre-deploy backup: removed old $old"
done
