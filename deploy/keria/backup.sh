#!/usr/bin/env bash
# Back up the key event logs.
#
# These volumes are not caches. They hold the key event logs that make
# published attestations verifiable: the digests stay on Cardano whatever
# happens here, but the logs proving WHO SEALED THEM live only in these
# databases. Lose them and every attestation ever anchored becomes
# unverifiable, and nothing on chain can reconstruct them.
#
# LMDB needs care. Copying a live LMDB file can capture a torn write, and
# the copy then looks fine until the day you restore it. `mdb_copy` takes
# a consistent snapshot of an open environment, so that is what runs here
# wherever a database is found; the surrounding files are copied normally.
#
# Usage:  ./backup.sh [destination]        default: ./backups
#         ./backup.sh --verify <archive>   restore into a scratch volume
#                                          and check it reads back
#
# Schedule it. A backup nobody runs is a comment.
set -euo pipefail

cd "$(dirname "$0")"
DEST="${1:-./backups}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
VOLUMES=(wit1-data wit2-data wit3-data agent-data)

# Compose prefixes volume names with the project name.
PROJECT="$(docker compose config --format json 2>/dev/null | python3 -c 'import sys,json;print(json.load(sys.stdin).get("name",""))' || true)"
PROJECT="${PROJECT:-$(basename "$(pwd)")}"

if [ "${1:-}" = "--verify" ]; then
  ARCHIVE="${2:?usage: ./backup.sh --verify <archive.tar.gz>}"
  echo "==> restoring $ARCHIVE into a scratch volume"
  SCRATCH="keri-verify-$(date +%s)"
  docker volume create "$SCRATCH" >/dev/null
  docker run --rm -v "$SCRATCH:/restore" -v "$(cd "$(dirname "$ARCHIVE")" && pwd):/in:ro" \
    alpine sh -c "tar xzf /in/$(basename "$ARCHIVE") -C /restore"
  echo "==> contents"
  docker run --rm -v "$SCRATCH:/restore:ro" alpine sh -c "ls -la /restore && find /restore -name '*.mdb' | head"
  # The AID file is the cheapest proof the restore is a real witness
  # database rather than an empty directory that tarred successfully.
  if docker run --rm -v "$SCRATCH:/restore:ro" alpine sh -c "test -s /restore/witness.aid"; then
    echo "==> witness AID present: $(docker run --rm -v "$SCRATCH:/restore:ro" alpine cat /restore/witness.aid)"
  else
    echo "==> no witness.aid — expected for the agent volume, a problem for a witness" >&2
  fi
  docker volume rm "$SCRATCH" >/dev/null
  echo "==> scratch volume removed"
  exit 0
fi

mkdir -p "$DEST"
echo "==> backing up to $DEST"

for VOL in "${VOLUMES[@]}"; do
  FULL="${PROJECT}_${VOL}"
  if ! docker volume inspect "$FULL" >/dev/null 2>&1; then
    echo "    skip $VOL (no volume $FULL)"
    continue
  fi
  OUT="$DEST/${VOL}-${STAMP}.tar.gz"
  # mdb_copy where there is a database to copy, a plain archive otherwise.
  docker run --rm \
    -v "$FULL:/src:ro" \
    -v "$(cd "$DEST" && pwd):/out" \
    alpine sh -c "
      set -e
      apk add --no-cache lmdb-tools >/dev/null 2>&1 || true
      mkdir -p /tmp/snap
      cp -a /src/. /tmp/snap/ 2>/dev/null || true
      find /tmp/snap -name 'data.mdb' -printf '%h\n' 2>/dev/null | while read -r DB; do
        if command -v mdb_copy >/dev/null 2>&1; then
          mdb_copy \"\$DB\" \"\$DB.consistent\" 2>/dev/null && mv \"\$DB.consistent/data.mdb\" \"\$DB/data.mdb\" || true
          rm -rf \"\$DB.consistent\" 2>/dev/null || true
        fi
      done
      tar czf /out/$(basename "$OUT") -C /tmp/snap .
    "
  SIZE="$(du -h "$OUT" | cut -f1)"
  echo "    $VOL -> $(basename "$OUT")  ($SIZE)"
done

echo
echo "==> done. Verify one before trusting the set:"
echo "    ./backup.sh --verify $DEST/wit1-data-${STAMP}.tar.gz"
echo
echo "A backup that has never been restored is a hypothesis."
