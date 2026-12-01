#!/usr/bin/env bash
# One image, two roles. `witness` inceptions and runs the witness;
# `agent` waits for the witness's AID and then runs KERIA pointed at it.
set -euo pipefail

ROLE="${1:-agent}"

case "$ROLE" in
  witness)
    python /opt/anyqr/bootstrap.py
    echo "==> witness on http/${WITNESS_HTTP_PORT:-5642} tcp/${WITNESS_TCP_PORT:-5632}"
    exec kli witness start \
      --name "${WITNESS_NAME:-anyqr-witness}" \
      --alias "${WITNESS_NAME:-anyqr-witness}" \
      -H "${WITNESS_HTTP_PORT:-5642}" \
      -T "${WITNESS_TCP_PORT:-5632}"
    ;;

  agent)
    : "${KERIA_PUBLIC_URL:?KERIA_PUBLIC_URL is required: the address browsers reach this agent on}"
    : "${WITNESS_OOBIS:?WITNESS_OOBIS is required: comma-separated public witness urls}"

    # Each witness's AID is derived from its salt, so it is not known
    # until that container has inceptioned and written it. Waiting here
    # keeps the compose file free of ordering hacks, and failing loudly
    # beats starting an agent that names a witness nobody can resolve.
    IFS=',' read -ra WIT_URLS <<< "$WITNESS_OOBIS"
    : > "${KERI_DIR}/witnesses.txt"
    IURLS=""
    IDX=0
    for URL in "${WIT_URLS[@]}"; do
      IDX=$((IDX + 1))
      AID_FILE="/wit/${IDX}/witness.aid"
      for _ in $(seq 1 90); do
        [ -s "$AID_FILE" ] && break
        echo "waiting for witness ${IDX} to incept…"
        sleep 2
      done
      if [ ! -s "$AID_FILE" ]; then
        echo "witness ${IDX} never wrote its AID — check that container" >&2
        exit 1
      fi
      AID="$(cat "$AID_FILE")"
      CLEAN="${URL%/}"
      [ -n "$IURLS" ] && IURLS="${IURLS},"
      IURLS="${IURLS}\"${CLEAN}/oobi/${AID}/controller\""
      echo "witness ${IDX}: ${AID}"
      # Printed so the operator can paste them into the app's
      # KERI_WITNESSES without digging them out of a volume.
      echo "${AID}" >> "${KERI_DIR}/witnesses.txt"
    done

    mkdir -p "${KERI_DIR}/conf"
    # `curls` is what this agent advertises as its own address; `iurls`
    # are OOBIs resolved at startup, which is what lets an identifier
    # name these witnesses without each client resolving them first.
    cat > "${KERI_DIR}/conf/keria.json" <<JSON
{ "dt": "2026-01-01T00:00:00.000000+00:00",
  "keria": { "dt": "2026-01-01T00:00:00.000000+00:00",
             "curls": ["${KERIA_PUBLIC_URL%/}/"] },
  "iurls": [${IURLS}],
  "durls": [] }
JSON

    echo "==> keria admin/3901 http/3902 boot/3903"
    exec keria start \
      --config-dir "${KERI_DIR}/conf" \
      --config-file keria \
      --loglevel "${KERIA_LOGLEVEL:-INFO}"
    ;;

  *)
    echo "unknown role '$ROLE' (expected: witness | agent)" >&2
    exit 2
    ;;
esac
