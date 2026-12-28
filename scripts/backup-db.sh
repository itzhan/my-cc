#!/usr/bin/env bash
# Daily compressed PostgreSQL backup for my-cc.
# Zero hardcoded secrets: reads POSTGRES_USER / POSTGRES_DB from inside the container.
set -euo pipefail

PG_CONTAINER="${PG_CONTAINER:-my-cc-postgres-1}"
BACKUP_DIR="${BACKUP_DIR:-/opt/my-cc/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="$BACKUP_DIR/mycc-${STAMP}.sql.gz"
TMP="${OUT}.tmp"

docker exec "$PG_CONTAINER" sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists --no-owner --no-privileges' \
  | gzip -9 > "$TMP"

chmod 600 "$TMP"
test -s "$TMP"
gzip -t "$TMP"
mv "$TMP" "$OUT"

find "$BACKUP_DIR" -maxdepth 1 -name 'mycc-*.sql.gz' -type f -mtime +"$RETENTION_DAYS" -delete

SIZE="$(du -h "$OUT" | cut -f1)"
echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] backup ok: $OUT ($SIZE)"
