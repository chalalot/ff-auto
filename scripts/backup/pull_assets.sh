#!/usr/bin/env bash
# Mirror asset directories (images/videos) from the VM to a local folder.
#
# Nothing is staged on the VM: files are streamed as an uncompressed tar over
# SSH straight into the local folder. Resumable -- each run lists remote files,
# compares path+size with what you already have, and only fetches the rest.
# If a transfer breaks, just run it again.
#
# usage: scripts/backup/pull_assets.sh <ssh-target> <remote-app-dir> [local-dest]
#   e.g. scripts/backup/pull_assets.sh ff-vm.us-central1-a.my-project /home/me/ff-auto ./backups/assets
#
# Env overrides:
#   ASSET_DIRS  dirs to pull (default: "Sorted processed results raw_video")
#   SSH_OPTS    extra ssh options, e.g. "-i ~/.ssh/google_compute_engine"
#   DRY_RUN=1   only report how many files / bytes would be fetched
set -euo pipefail

if [[ $# -lt 2 ]]; then
  sed -n '2,16p' "$0"
  exit 1
fi
SSH_TARGET=$1
REMOTE_APP_DIR=$2
DEST=${3:-./backups/assets}
ASSET_DIRS=${ASSET_DIRS:-Sorted processed results raw_video}
SSH_OPTS=${SSH_OPTS:-}

mkdir -p "$DEST"
cd "$DEST"

# Live SQLite files are covered by pull_db.sh; skip them (and their journals) here.
FIND_ARGS="-type f -not -name '*.db' -not -name '*.db-*'"

list_remote() {
  # shellcheck disable=SC2086
  ssh $SSH_OPTS "$SSH_TARGET" "cd '$REMOTE_APP_DIR' && for d in $ASSET_DIRS; do
      [ -d \"\$d\" ] && find \"\$d\" $FIND_ARGS -printf '%s\t%p\n'; done; true" > .remote.tsv
}

list_local() {
  : > .local.tsv
  for d in $ASSET_DIRS; do
    [[ -d "$d" ]] && eval find "\"\$d\"" "$FIND_ARGS" -printf "'%s\t%p\n'" >> .local.tsv
  done
  return 0
}

# Writes .todo.lst (paths missing locally or with a different size); prints "<files> <bytes>".
diff_lists() {
  # FILENAME check, not NR==FNR: the local list is empty on the first run.
  awk -F'\t' 'FILENAME == ARGV[1] { have[$2] = $1; next }
              have[$2] != $1 { print $2 > ".todo.lst"; n++; s += $1 }
              END { printf "%d %d\n", n, s }' .local.tsv .remote.tsv
}

human() { awk -v b="$1" 'BEGIN { split("B KB MB GB TB", u); i = 1; while (b >= 1024 && i < 5) { b /= 1024; i++ } printf "%.1f %s", b, u[i] }'; }

echo "[pull_assets] listing remote files ($ASSET_DIRS) ..." >&2
list_remote
list_local
: > .todo.lst
read -r n bytes < <(diff_lists)
total=$(wc -l < .remote.tsv)
echo "[pull_assets] remote: $total files; to fetch: $n files, $(human "$bytes")" >&2

if [[ "$n" -eq 0 ]]; then
  echo "[pull_assets] up to date." >&2
  exit 0
fi
if [[ "${DRY_RUN:-}" == 1 ]]; then
  echo "[pull_assets] dry run; file list in $DEST/.todo.lst" >&2
  exit 0
fi

# Remote tar reads the file list from stdin; local tar unpacks the stream.
set +e
# shellcheck disable=SC2086
ssh $SSH_OPTS -o Compression=no "$SSH_TARGET" \
  "cd '$REMOTE_APP_DIR' && tar -cf - --verbatim-files-from -T -" < .todo.lst | tar -xf -
status=("${PIPESTATUS[@]}")
set -e

list_local
: > .todo.lst
read -r n bytes < <(diff_lists)
if [[ "$n" -eq 0 ]]; then
  echo "[pull_assets] done, all $total files present." >&2
  rm -f .todo.lst
else
  echo "[pull_assets] $n files ($(human "$bytes")) still missing (ssh/tar exit: ${status[*]})." >&2
  echo "[pull_assets] re-run to resume; remaining list in $DEST/.todo.lst" >&2
  exit 1
fi
