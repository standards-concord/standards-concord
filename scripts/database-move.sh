#!/bin/bash
# Moves Concord's data from one Postgres database to another (docs/database-move.md), using the cutover tool
# (apps/server/src/migrate/cli.ts): export the source to SQLite and git repositories on this machine, copy that into
# the target, and verify the copy against it. Run by .github/workflows/database-move.yml, or by hand.
#
#   SOURCE_URL=postgres://… TARGET_URL=postgres://… bash scripts/database-move.sh check
#       counts in both, the target's certificate chain, whether the site is read-only. Changes no data (opening a
#       database creates Concord's empty table there if it has none, as the app's first request would).
#   SOURCE_URL=… TARGET_URL=… bash scripts/database-move.sh copy
#       the copy, only into an empty target and only while SITE (if set) is read-only, ending with "Verified:".
#
# DATABASE_CA_CERT (a PEM) is an authority to trust besides the public ones, for a provider that signs its own
# certificates (Supabase); it applies to both databases. Prints counts, collection names, certificate names and the tool's summary lines, never a URL or a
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

# Collection counts through the app's own driver (so DATABASE_CA_CERT and the provider's URL parameters apply). Any
# failure stops the script: an unreadable database must never pass for an empty one.
counts() {
  local out
  out=$(cd "$root/apps/server" && DATABASE_URL=$1 CONCORD_DATABASE_VAR= node --import tsx src/migrate/cli.ts counts 2>"$work/counts.err") || {
    echo "Couldn't read that database: $(grep -o 'Failed: .*' "$work/counts.err" | head -1 | cut -c1-120)" >&2
    exit 1
  }
  printf '%s\n' "$out"
}
total() { counts "$1" | awk '$1 == "total" { print $2 }'; }
hostport() { node -e 'const u = new URL(process.argv[1]); console.log(`${u.hostname}:${u.port || 5432}`)' "$1"; }

# Whether the site refuses changes as CONCORD_READ_ONLY makes it: a POST answered 503 with the read-only message.
read_only() {
  [ -n "${SITE:-}" ] || { echo "no SITE given"; return 0; }
  local body
  body=$(curl -s -m 20 -X POST -H 'content-type: application/json' -d '{}' "$SITE/api/feedback" || true)
  if grep -q 'read-only' <<<"$body"; then echo yes; else echo no; fi
}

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
# Counts last: if the target's certificate isn't trusted, the chain above says which authority to add.
echo "== Source"
counts "$SOURCE_URL"
echo "== Target"
counts "$TARGET_URL"

[ "$step" = copy ] || exit 0

[ "$(read_only)" != no ] || { echo "The site still accepts changes: set CONCORD_READ_ONLY=true and redeploy first, or changes made during the copy are lost."; exit 1; }
n=$(total "$TARGET_URL")
[ "$n" = 0 ] || { echo "The target has ${n:-unknown} documents: copy only into an empty database."; exit 1; }

cd "$root/apps/server"
# Only the tool's summary lines reach the log: its error messages and notes can name documents, people's ids and
# file paths. Everything it printed is kept in $work, which is deleted at the end.
summary() { grep -E '^(Exported|Copied|Imported|Verified:)' "$1" | sed -E 's# to /[^ ,]*# to the runner#g' || true; }
echo "== Export from the source"
start=$(date +%s)
if ! DATABASE_URL=$SOURCE_URL CONCORD_DATABASE_VAR= node --import tsx src/migrate/cli.ts export --to "$work/export" >"$work/export.log" 2>&1; then
  summary "$work/export.log"; echo "The export failed (details withheld from this public log)."; exit 1
fi
summary "$work/export.log"
echo "== Copy into the target, and verify"
DATABASE_URL=$TARGET_URL CONCORD_DATABASE_VAR= node --import tsx src/migrate/cli.ts copy --from "$work/export" --from-database >"$work/copy.log" 2>&1 || true
summary "$work/copy.log"
notes=$(grep -c '^  note:' "$work/copy.log" || true)
[ "$notes" = 0 ] || echo "($notes notes withheld from this public log)"
grep -q '^Verified:' "$work/copy.log" || { echo "The copy did not verify (details withheld from this public log). The target now holds a partial copy: empty it before trying again."; exit 1; }
echo "== Took $(( $(date +%s) - start )) s. Target now:"
counts "$TARGET_URL"
