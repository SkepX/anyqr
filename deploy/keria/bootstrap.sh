#!/usr/bin/env bash
# Bring the identity stack up on a fresh host, idempotently.
#
# WHY A SCRIPT AND NOT A README STEP. Three of the checks below are
# cheap before the stack starts and expensive after. Caddy asks Let's
# Encrypt for seven certificates the moment it boots, and a rate limit
# earned by a typo in .env costs an hour of waiting; a reused salt is
# not visible until attestations are already being made against a
# witness that turns out to be the same witness twice more. So this
# refuses to start rather than start wrong.
set -euo pipefail
cd "$(dirname "$0")"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
die() { printf '\n\033[31mFAILED:\033[0m %s\n\n' "$*" >&2; exit 1; }

say "1/6  host"
command -v docker >/dev/null || die "docker is not installed"
docker compose version >/dev/null 2>&1 || die "docker compose v2 is not available"
echo "  $(docker --version)"

say "2/6  .env"
[ -f .env ] || die ".env is missing. Copy the prepared keria.env here as .env."
# shellcheck disable=SC1091
set -a; . ./.env; set +a
for v in WIT1_SALT WIT2_SALT WIT3_SALT WIT1_HOST WIT2_HOST WIT3_HOST \
         KERIA_ADMIN_HOST KERIA_HTTP_HOST KERIA_BOOT_HOST SCHEMA_HOST; do
  [ -n "${!v:-}" ] || die "$v is empty in .env"
done
echo "  all required variables set"

say "3/6  salts are three, not one"
# A witness's AID is derived from its salt. Reusing one gives the three
# containers the SAME identifier -- one witness wearing three hats --
# and toad 2 would then be satisfied by a single point of failure,
# which is exactly what running three is meant to prevent.
n=$(printf '%s\n%s\n%s\n' "$WIT1_SALT" "$WIT2_SALT" "$WIT3_SALT" | sort -u | wc -l | tr -d ' ')
[ "$n" = "3" ] || die "the three witness salts are not distinct ($n unique). Generate three."
echo "  three distinct salts"

say "4/6  the ACDC schema is present"
# Its SAID is a digest of the file, so the bytes must be the committed
# ones -- a reformatted copy is a different schema and every credential
# issued against the original stops validating.
f=$(ls ../../scripts/schema/*.json 2>/dev/null | head -1) || true
[ -n "${f:-}" ] || die "../../scripts/schema/ is empty. Pull the commit that adds it."
said=$(basename "$f" .json)
command -v node >/dev/null && {
  id=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).$id)' "$f")
  [ "$id" = "$said" ] || die "schema \$id ($id) does not match its filename ($said) -- the file was edited"
}
echo "  $said"

say "5/6  starting"
# --build, always. bootstrap.py and the entrypoint are COPYed into the
# image, so a plain `up -d` silently reuses the old ones: compose-level
# changes like a volume path take effect while the code inside the
# container does not, and the result is a half-applied fix that looks
# like the fix did not work. Rebuilding is cheap -- the layers cache.
docker compose up -d --build
echo "  waiting for the three witnesses to receipt their own inception..."
for i in $(seq 1 40); do
  up=$(docker compose ps --format '{{.Service}} {{.Health}}' 2>/dev/null \
       | awk '$1 ~ /^wit/ && $2 == "healthy"' | wc -l | tr -d ' ')
  [ "$up" = "3" ] && break
  sleep 5
done
[ "${up:-0}" = "3" ] || {
  docker compose ps
  die "witnesses did not become healthy. 'docker compose logs wit1' is the place to look."
}
echo "  three witnesses healthy"

say "6/6  witness AIDs — these go in the app's environment"
# Derived from the salts, never chosen, so they cannot be written down
# ahead of time.
for w in wit1 wit2 wit3; do
  aid=$(docker compose exec -T "$w" sh -c "cat \$KERI_DIR/witness.aid" 2>/dev/null || echo "(not ready)")
  printf '  %-5s %s\n' "$w" "$aid"
done

cat <<EOF

Certificates: docker compose logs -f caddy   (seven names, first boot only)

Then verify from a laptop -- reachability is not the question, a stack
can answer on every port and still not produce a verifiable attestation:

  KERIA_URL=https://${KERIA_ADMIN_HOST} \\
  KERIA_BOOT_URL=https://${KERIA_BOOT_HOST} \\
  KERI_WITNESS_URL=https://${WIT1_HOST},https://${WIT2_HOST},https://${WIT3_HOST} \\
  ANYQR_SCHEMA_OOBI=https://${SCHEMA_HOST}/oobi/${said} \\
  pnpm keria:check

Then: pnpm e2e:keri
And schedule ./backup.sh -- the volumes are databases, not caches.
EOF
