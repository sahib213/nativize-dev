#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
pgbin=${PGBIN:-$(pg_config --bindir)}
port=${MIGRATION_TEST_PORT:-42912}
cluster=$(mktemp -d "${TMPDIR:-/tmp}/nativize-e2e.XXXXXXXX")
cleanup() {
  "$pgbin/pg_ctl" -D "$cluster/pg" -m fast -w stop >/dev/null 2>&1 || true
  [[ $cluster == */nativize-e2e.* ]] && rm -rf -- "$cluster"
}
trap cleanup EXIT
"$pgbin/initdb" -D "$cluster/pg" -A trust --no-locale >/dev/null
"$pgbin/pg_ctl" -D "$cluster/pg" -l "$cluster/postgres.log" -o "-k $cluster -p $port -c listen_addresses=127.0.0.1" -w start
for db in move_source move_target move_sandbox move_background move_restore; do
  "$pgbin/createdb" -h 127.0.0.1 -p "$port" "$db"
done
"$pgbin/psql" -X -h 127.0.0.1 -p "$port" -d postgres -f test/migration-queue.sql
connection="postgresql://$(id -un)@127.0.0.1:$port"
export TEST_HELPER_KEY=$(node -e 'process.stdout.write(require("./website/lib/migration-helper-code").randomKey())')
TEST_SOURCE_HELPER=$(node -e 'process.stdout.write(require("./website/lib/migration-helper-code").helperCode(process.env.TEST_HELPER_KEY))') \
TEST_QUEUE_DATABASE="$connection/postgres" TEST_SOURCE_DATABASE="$connection/move_source" TEST_DESTINATION_DATABASE="$connection/move_target" TEST_SANDBOX_DATABASE="$connection/move_sandbox" TEST_BACKGROUND_DATABASE="$connection/move_background" \
  deno test --no-lock --node-modules-dir=none --allow-env --allow-read="$root" --allow-net="127.0.0.1:$port" test/postgres-migration-e2e.ts
PATH="$pgbin:$PATH" PGINTEGRATION_ROOT="$cluster" PGINTEGRATION_URL="$connection" node tools/test-backup-restore.cjs
