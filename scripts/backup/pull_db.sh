#!/usr/bin/env bash
# Run dump_db.sh on the VM over SSH (no deploy needed -- the script is piped in),
# then download and unpack the resulting tarball locally.
#
# usage: scripts/backup/pull_db.sh <ssh-target> <remote-app-dir> [local-dest]
#   e.g. scripts/backup/pull_db.sh ff-vm.us-central1-a.my-project /home/me/ff-auto
#
# Env overrides:
#   REMOTE_ENV   env assignments for the remote dump, e.g. "DOCKER='sudo docker'"
#   SSH_OPTS     extra ssh/scp options, e.g. "-i ~/.ssh/google_compute_engine"
#   DELETE_REMOTE=1  remove the tarball from the VM after a successful download
set -euo pipefail

if [[ $# -lt 2 ]]; then
  sed -n '2,13p' "$0"
  exit 1
fi
SSH_TARGET=$1
REMOTE_APP_DIR=$2
DEST=${3:-./backups}
HERE=$(cd "$(dirname "$0")" && pwd)
SSH_OPTS=${SSH_OPTS:-}

mkdir -p "$DEST"

echo "[pull_db] dumping on $SSH_TARGET:$REMOTE_APP_DIR ..." >&2
# shellcheck disable=SC2086
out=$(ssh $SSH_OPTS "$SSH_TARGET" "${REMOTE_ENV:-} bash -s -- '$REMOTE_APP_DIR'" < "$HERE/dump_db.sh")
remote_file=$(grep '^BACKUP_FILE=' <<<"$out" | tail -1 | cut -d= -f2-)
if [[ -z "$remote_file" ]]; then
  echo "[pull_db] remote dump did not report BACKUP_FILE; aborting" >&2
  exit 1
fi

echo "[pull_db] downloading $remote_file ..." >&2
# shellcheck disable=SC2086
scp $SSH_OPTS "$SSH_TARGET:$remote_file" "$DEST/"
local_file=$DEST/$(basename "$remote_file")
tar -C "$DEST" -xzf "$local_file"
name=$(basename "$local_file" .tar.gz)

echo "[pull_db] saved $local_file" >&2
echo "[pull_db] unpacked to $DEST/$name:" >&2
cat "$DEST/$name/sqlite/summary.txt" >&2 2>/dev/null || true
cat "$DEST/$name/postgres/summary.txt" >&2 2>/dev/null || true

if [[ "${DELETE_REMOTE:-}" == 1 ]]; then
  # shellcheck disable=SC2086
  ssh $SSH_OPTS "$SSH_TARGET" "rm -f '$remote_file'"
  echo "[pull_db] removed remote $remote_file" >&2
fi
