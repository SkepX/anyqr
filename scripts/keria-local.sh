#!/usr/bin/env bash
# A local KERIA agent and witness, for exercising the identity path.
#
# A CIP-0170 attestation is authenticated by a seal in the signer's key
# event log, so without an agent the identity code can only be written, not
# proven. This brings one up.
#
# Usage:  pnpm keria:up          (then leave it running)
#         pnpm e2e:keri          (in another shell)
set -euo pipefail

ROOT="${KERI_HOME:-${TMPDIR:-/tmp}/anyqr-keri}"
VENV="$ROOT/venv"
export DYLD_LIBRARY_PATH="${DYLD_LIBRARY_PATH:-}:$(brew --prefix libsodium 2>/dev/null)/lib"
export HOME="$ROOT/home"
export WIT_HTTP WIT_TCP KERIA_ADMIN KERIA_HTTP KERIA_BOOT

mkdir -p "$ROOT/conf" "$ROOT/home"

if [ ! -x "$VENV/bin/keria" ]; then
  echo "==> installing keria into $VENV"
  # keripy needs libsodium; pysodium builds against it.
  command -v brew >/dev/null && brew list libsodium >/dev/null 2>&1 || brew install libsodium
  python3.12 -m venv "$VENV"
  "$VENV/bin/pip" install --quiet --upgrade pip
  "$VENV/bin/pip" install --quiet keria
  # keri declares lmdb>=1.4.1, so pip resolves 3.0.0 — which raises
  # "environment is already open in this process" where keri opens the same
  # LMDB twice. Older py-lmdb allows it. Pin until keri catches up.
  "$VENV/bin/pip" install --quiet "lmdb==1.4.1"
fi

# Ports are overridable because this machine may already be running
# another KERI stack — Veridian's compose, for instance, which takes
# 3901-3903 and 5642-5647. Defaults are unchanged, so an existing setup
# behaves exactly as before.
WIT_HTTP="${WIT_HTTP:-5642}"
WIT_TCP="${WIT_TCP:-5632}"
KERIA_ADMIN="${KERIA_ADMIN:-3901}"
KERIA_HTTP="${KERIA_HTTP:-3902}"
KERIA_BOOT="${KERIA_BOOT:-3903}"

# The witness salt is FIXED, so its AID is deterministic: the same salt
# always yields BBilc4… whatever port it listens on. That is why moving
# ports does not invalidate anything already anchored against it.
WIT_SALT=0AB3YW5uLXRoZS13aXRuZXNz
WIT_AID=BBilc4-L3tFUnfM_wJr4S4OJanAv_VmF_dJNN6vkf2Ha

if [ ! -d "$HOME/.keri/ks/wan" ]; then
  echo "==> inceptioning the witness"
  cat > "$ROOT/conf/wan.json" <<JSON
{ "wan": { "dt": "2026-01-01T00:00:00.000000+00:00",
           "curls": ["tcp://127.0.0.1:'"$WIT_TCP"'/", "http://127.0.0.1:'"$WIT_HTTP"'/"] },
  "iurls": [] }
JSON
  "$VENV/bin/kli" init --name wan --nopasscode --salt "$WIT_SALT" \
    --config-dir "$ROOT/conf" --config-file wan
  "$VENV/bin/kli" incept --name wan --alias wan \
    --icount 1 --isith 1 --ncount 0 --nsith 0 --toad 0
  echo "==> writing the witness's endpoint records"
  # `Hab.inceptCnfg` creates these from a config file's `curls`, but it
  # returns early unless the Habery was built with a config SECTION named
  # for the Hab — and `kli incept` offers no way to pass both a config dir
  # and a file name, while `kli witness start --config-dir` crashes on
  # `Configer.get(default=)` in keri 1.2.12. Without them a resolving agent
  # fetches the witness's KEL and then has no endpoint to POST events to,
  # so inception hangs waiting for a receipt that is never requested.
  "$VENV/bin/python" - <<'PYEOF'
import os
from keri.app import habbing
from keri import help, kering

with habbing.openHby(name="wan", base="", temp=False, salt=None) as hby:
    hab = hby.habByName("wan")
    dt = help.nowIso8601()
    msgs = bytearray()
    msgs.extend(hab.makeEndRole(eid=hab.pre, role=kering.Roles.controller, stamp=dt))
    import os
    for url, scheme in ((f"http://127.0.0.1:{os.environ['WIT_HTTP']}/", "http"),
                        (f"tcp://127.0.0.1:{os.environ['WIT_TCP']}/", "tcp")):
        msgs.extend(hab.makeLocScheme(url=url, scheme=scheme, stamp=dt))
    hab.psr.parse(ims=bytearray(msgs))
    print("   endpoints:", hby.db.locs.get(keys=(hab.pre, "http")).url)
PYEOF
fi

cat > "$ROOT/conf/keria.json" <<JSON
{ "dt": "2026-01-01T00:00:00.000000+00:00",
  "keria": { "dt": "2026-01-01T00:00:00.000000+00:00",
             "curls": ["http://127.0.0.1:$KERIA_HTTP/"] },
  "iurls": ["http://127.0.0.1:$WIT_HTTP/oobi/$WIT_AID/controller"],
  "durls": [] }
JSON

echo "==> witness on http/$WIT_HTTP tcp/$WIT_TCP"
"$VENV/bin/kli" witness start --name wan --alias wan -H "$WIT_HTTP" -T "$WIT_TCP" \
  > "$ROOT/wan.log" 2>&1 &
WIT_PID=$!

until lsof -nP -iTCP:"$WIT_HTTP" -sTCP:LISTEN >/dev/null 2>&1; do sleep 1; done

echo "==> keria on admin/$KERIA_ADMIN http/$KERIA_HTTP boot/$KERIA_BOOT"
"$VENV/bin/keria" start --config-dir "$ROOT/conf" --config-file keria \
  --admin-http-port "$KERIA_ADMIN" --http "$KERIA_HTTP" --boot "$KERIA_BOOT" \
  --loglevel INFO > "$ROOT/keria.log" 2>&1 &
KERIA_PID=$!

until lsof -nP -iTCP:"$KERIA_BOOT" -sTCP:LISTEN >/dev/null 2>&1; do sleep 1; done

cat <<MSG

Both up. Logs in $ROOT.

  export KERIA_URL=http://127.0.0.1:$KERIA_ADMIN
  export KERIA_BOOT_URL=http://127.0.0.1:$KERIA_BOOT
  export KERIA_BRAN=anyqrMerchantKeri0012       # 21 characters
  export KERI_WITNESSES=BBilc4-L3tFUnfM_wJr4S4OJanAv_VmF_dJNN6vkf2Ha
  export KERI_WITNESS_OOBIS=http://127.0.0.1:$WIT_HTTP/oobi/BBilc4-L3tFUnfM_wJr4S4OJanAv_VmF_dJNN6vkf2Ha/controller
  export KERI_TOAD=1
  export KERI_WITNESS_URL=http://127.0.0.1:$WIT_HTTP

Then: pnpm e2e:keri

For pnpm e2e:authority you also need the schema served, because an
AUTH_BEGIN publishes a credential chain and a credential needs a schema
the agent can resolve:

  pnpm acdc:schema     # once — writes it and prints its SAID
  pnpm schema:up       # serves it at /oobi/{said} on port 7723

Identifiers are created WITH the witness, so their key event logs are
fetchable from it by anyone — which is what makes a seal checkable by a
third party rather than only through the agent holding the keys. The last
three assertions in `e2e:keri` do exactly that.

MSG
trap 'kill $WIT_PID $KERIA_PID 2>/dev/null' INT TERM
wait
