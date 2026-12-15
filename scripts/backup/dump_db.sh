#!/usr/bin/env bash
# Snapshot every ff-auto database on the server into one small tarball:
#   - all SQLite files (image_logs.db, evaluations.db, raw_video/video_logs.db, ...)
#     copied with SQLite's online backup API (safe while the app is running)
#   - the Postgres DB from DATABASE_URL in .env (pg_dump custom format)
#   - prompts/ (small, bind-mounted and editable on the server)
#   - a manifest of asset files (size, mtime, path) -- NOT the assets themselves;
#     fetch those with pull_assets.sh.
#
# Run on the VM:     bash scripts/backup/dump_db.sh [APP_DIR]
# Or from local:     ssh <vm> "bash -s -- /path/to/ff-auto" < scripts/backup/dump_db.sh
#                    (pull_db.sh does this for you)
#
# Env overrides:
#   BACKUP_DIR      where the tarball is written   (default: $HOME/ff-auto-backups)
#   DOCKER          docker command                 (default: docker; e.g. "sudo docker")
#   DOCKER_NETWORK  network the postgres host is on (default: ff-shared-net)
#   PG_IMAGE        image providing pg_dump        (default: postgres:18-alpine; must be >= server major)
#   SKIP_PG=1       skip the Postgres dump
#   ASSET_DIRS      dirs listed in the manifest    (default: "Sorted processed results raw_video")
#
# Last line of output is BACKUP_FILE=<path> (parsed by pull_db.sh).
set -euo pipefail

if [[ -n "${1:-}" ]]; then
  APP_DIR=$1
elif [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  APP_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
else
  echo "usage: dump_db.sh APP_DIR" >&2
  exit 1
fi
APP_DIR=$(cd "$APP_DIR" && pwd)

BACKUP_DIR=${BACKUP_DIR:-$HOME/ff-auto-backups}
DOCKER=${DOCKER:-docker}
DOCKER_NETWORK=${DOCKER_NETWORK:-ff-shared-net}
PG_IMAGE=${PG_IMAGE:-postgres:18-alpine}
ASSET_DIRS=${ASSET_DIRS:-Sorted processed results raw_video}

TS=$(date -u +%Y%m%dT%H%M%SZ)
NAME=ff-auto-db-$TS
mkdir -p "$BACKUP_DIR"
STAGE=$(mktemp -d "$BACKUP_DIR/.stage.XXXXXX")
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/$NAME"
OUT=$STAGE/$NAME

log() { echo "[dump] $*" >&2; }

log "app dir:    $APP_DIR"
log "backup dir: $BACKUP_DIR"
df -h "$BACKUP_DIR" >&2 || true

# --- SQLite -------------------------------------------------------------------
# Online backup + integrity check + row counts, written to sqlite/summary.txt.
PY_BACKUP='
import sqlite3, sys
src_path, dst_path = sys.argv[1], sys.argv[2]
src = sqlite3.connect(src_path, timeout=60)
dst = sqlite3.connect(dst_path)
src.backup(dst)
src.close()
ok = dst.execute("PRAGMA integrity_check").fetchone()[0]
print(f"{src_path}: integrity={ok}")
for (t,) in dst.execute("SELECT name FROM sqlite_master WHERE type=\"table\" ORDER BY name"):
    n = dst.execute(f"SELECT COUNT(*) FROM \"{t}\"").fetchone()[0]
    print(f"  {t}: {n}")
dst.close()
'

sqlite_backup() {  # <src> <dst>
  local src=$1 dst=$2
  mkdir -p "$(dirname "$dst")"
  if command -v python3 >/dev/null 2>&1; then
    python3 -c "$PY_BACKUP" "$src" "$dst"
  else
    # No host python: run the same code in a throwaway container.
    local sdir ddir
    sdir=$(cd "$(dirname "$src")" && pwd)
    ddir=$(cd "$(dirname "$dst")" && pwd)
    $DOCKER run --rm -v "$sdir:/src" -v "$ddir:/dst" python:3.11-slim \
      python -c "$PY_BACKUP" "/src/$(basename "$src")" "/dst/$(basename "$dst")"
  fi
}

mapfile -t DBS < <(cd "$APP_DIR" && find . -maxdepth 3 -type f -name '*.db' \
  -not -path './.git/*' -not -path '*/node_modules/*' | sed 's#^\./##' | sort)

if [[ ${#DBS[@]} -eq 0 ]]; then
  log "WARNING: no *.db files found under $APP_DIR"
fi
mkdir -p "$OUT/sqlite"
for rel in "${DBS[@]}"; do
  log "sqlite: $rel ($(du -h "$APP_DIR/$rel" | cut -f1))"
  sqlite_backup "$APP_DIR/$rel" "$OUT/sqlite/$rel" | tee -a "$OUT/sqlite/summary.txt" >&2
done
# Docker creates a *directory* when a bind-mount source file is missing; flag that.
for f in image_logs.db evaluations.db; do
  [[ -d "$APP_DIR/$f" ]] && log "WARNING: $APP_DIR/$f is a directory (bind mount created it), not a DB"
done

# --- Postgres -----------------------------------------------------------------
if [[ "${SKIP_PG:-}" == 1 ]]; then
  log "postgres: skipped (SKIP_PG=1)"
else
  PG_URL=${DATABASE_URL:-}
  if [[ -z "$PG_URL" && -f "$APP_DIR/.env" ]]; then
    PG_URL=$(grep -E '^DATABASE_URL=' "$APP_DIR/.env" | tail -1 | cut -d= -f2- \
      | sed -e 's/^["'\'']//' -e 's/["'\'']$//' -e 's/\r$//')
  fi
  if [[ -z "$PG_URL" ]]; then
    log "postgres: no DATABASE_URL found, skipping"
  else
    log "postgres: $(sed -E 's#://[^@]*@#://***@#' <<<"$PG_URL") via network $DOCKER_NETWORK"
    mkdir -p "$OUT/postgres"
    $DOCKER run --rm --network "$DOCKER_NETWORK" -e PGURL="$PG_URL" "$PG_IMAGE" \
      sh -c 'pg_dump --format=custom --no-owner --no-privileges "$PGURL"' \
      > "$OUT/postgres/ffauto.dump"
    tables=$($DOCKER run --rm -i "$PG_IMAGE" pg_restore --list < "$OUT/postgres/ffauto.dump" \
      | grep -c 'TABLE DATA' || true)
    log "postgres: $(du -h "$OUT/postgres/ffauto.dump" | cut -f1), $tables tables with data"
    echo "tables_with_data=$tables" > "$OUT/postgres/summary.txt"
  fi
fi

# --- prompts + asset manifest -------------------------------------------------
if [[ -d "$APP_DIR/prompts" ]]; then
  tar -C "$APP_DIR" -czf "$OUT/prompts.tar.gz" prompts
fi

log "building asset manifest for: $ASSET_DIRS"
{
  printf 'size\tmtime\tpath\n'
  for d in $ASSET_DIRS; do
    [[ -d "$APP_DIR/$d" ]] && (cd "$APP_DIR" && find "$d" -type f -printf '%s\t%TY-%Tm-%Td %TH:%TM\t%p\n')
  done
} > "$OUT/assets_manifest.tsv"
for d in $ASSET_DIRS; do
  [[ -d "$APP_DIR/$d" ]] && log "  $(du -sh "$APP_DIR/$d" | cut -f1)	$d ($(find "$APP_DIR/$d" -type f | wc -l) files)"
done

# --- pack ---------------------------------------------------------------------
(cd "$APP_DIR" && git rev-parse HEAD 2>/dev/null || echo unknown) > "$OUT/git_commit.txt"
date -u +%Y-%m-%dT%H:%M:%SZ > "$OUT/created_at.txt"

FINAL=$BACKUP_DIR/$NAME.tar.gz
tar -C "$STAGE" -czf "$FINAL" "$NAME"
log "done: $FINAL ($(du -h "$FINAL" | cut -f1))"
echo "BACKUP_FILE=$FINAL"
