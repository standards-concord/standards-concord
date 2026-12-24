#!/bin/bash
# Moves Concord's data from one Postgres database to another (docs/database-move.md), using the cutover tool
# (apps/server/src/migrate/cli.ts): export the source to SQLite and git repositories on this machine, copy that into
# the target, and verify the copy against it. Run by .github/workflows/database-move.yml, or by hand.
#
#   SOURCE_URL=postgres://… TARGET_URL=postgres://… bash scripts/database-move.sh check
#       counts in both, the target's certificate chain, whether the site is read-only. Changes nothing.
#   SOURCE_URL=… TARGET_URL=… bash scripts/database-move.sh copy
#       the copy, only into an empty target and only while SITE (if set) is read-only, ending with "Verified:".
#
# DATABASE_CA_CERT (a PEM) is the authority the target's certificate must come from, when it isn't a public one
# (Supabase). Prints counts, collection names, certificate names and the tool's summary lines, never a URL or a
# document: the workflow's log is public.
set +x
set -euo pipefail
umask 077
step=${1:-}
[ "$step" = check ] || [ "$step" = copy ] || { echo "usage: database-move.sh check|copy" >&2; exit 2; }
: "${SOURCE_URL:?SOURCE_URL is not set}" "${TARGET_URL:?TARGET_URL is not set}"
[ "$SOURCE_URL" != "$TARGET_URL" ] || { echo "The source and target are the same database: stopping"; exit 1; }
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Collection counts, by psql (libpq: TLS without checking the certificate, enough for counting). "none" when the
# database has no documents table yet.
counts() {
  local url=$1
  if [ "$(psql "$url" -XAtqc "SELECT to_regclass('public.docs') IS NOT NULL")" != t ]; then echo none; return; fi
  psql "$url" -XAtqF ' ' -c "SELECT collection, count(*) FROM docs GROUP BY 1 ORDER BY 1"
}
total() {
  if [ "$(psql "$1" -XAtqc "SELECT to_regclass('public.docs') IS NOT NULL")" != t ]; then echo 0; return; fi
  psql "$1" -XAtqc "SELECT count(*) FROM docs"
}
hostport() { node -e 'const u = new URL(process.argv[1]); console.log(`${u.hostname}:${u.port || 5432}`)' "$1"; }

# Whether the site refuses changes as CONCORD_READ_ONLY makes it: a POST answered 503 with the read-only message.
read_only() {
  [ -n "${SITE:-}" ] || { echo "no SITE given"; return 0; }
  local body
  body=$(curl -s -m 20 -X POST -H 'content-type: application/json' -d '{}' "$SITE/api/feedback" || true)
  if grep -q 'read-only' <<<"$body"; then echo yes; else echo no; fi
}

echo "== Source"
counts "$SOURCE_URL"
echo "== Target ($(hostport "$TARGET_URL" | sed 's/^[^.]*\./…./'))"
counts "$TARGET_URL"
echo "== Target's certificate chain"
openssl s_client -starttls postgres -connect "$(hostport "$TARGET_URL")" -showcerts </dev/null 2>/dev/null \
  | awk '/BEGIN CERTIFICATE/,/END CERTIFICATE/' >"$work/chain.pem" || true
if [ -s "$work/chain.pem" ]; then
  csplit -s -z -f "$work/cert" "$work/chain.pem" '/-----BEGIN CERTIFICATE-----/' '{*}'
  for c in "$work"/cert*; do openssl x509 -in "$c" -noout -subject -issuer -fingerprint -sha256 | sed 's/^/  /'; done
else
  echo "  (no TLS certificate offered)"
fi
if [ -n "${DATABASE_CA_CERT:-}" ]; then
  printf '%b\n' "$DATABASE_CA_CERT" >"$work/ca.pem"
  echo "  DATABASE_CA_CERT: $(openssl x509 -in "$work/ca.pem" -noout -subject -fingerprint -sha256 | tr '\n' ' ')"
fi
echo "== Site read-only: $(read_only)"

[ "$step" = copy ] || exit 0

[ "$(read_only)" != no ] || { echo "The site still accepts changes: set CONCORD_READ_ONLY=true and redeploy first, or changes made during the copy are lost."; exit 1; }
[ "$(total "$TARGET_URL")" = 0 ] || { echo "The target already has documents: copy only into an empty database."; exit 1; }

cd "$root/apps/server"
echo "== Export from the source"
start=$(date +%s)
DATABASE_URL=$SOURCE_URL DATABASE_CA_CERT= CONCORD_DATABASE_VAR= node --import tsx src/migrate/cli.ts export --to "$work/export" 2>&1 | grep -v -e Warning -e trace-warnings
echo "== Copy into the target, and verify"
DATABASE_URL=$TARGET_URL CONCORD_DATABASE_VAR= node --import tsx src/migrate/cli.ts copy --from "$work/export" 2>&1 | grep -v -e Warning -e trace-warnings | tee "$work/copy.log"
grep -q '^Verified:' "$work/copy.log" || { echo "The copy did not verify."; exit 1; }
echo "== Took $(( $(date +%s) - start )) s. Target now:"
counts "$TARGET_URL"
