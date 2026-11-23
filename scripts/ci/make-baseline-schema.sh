#!/usr/bin/env bash
# scripts/ci/make-baseline-schema.sh: regenerate tests/db/baseline-schema.sql on the server, as death (needs docker).
# The baseline is the schema (no rows) of every table that NO migration creates: tables made by runtime code or
# before migrations/ began at 037. CI loads it into an empty database before running every migration.
# Regenerate only on purpose (for example after a table is dropped in production); review the diff; ship it.
#   1. start a throwaway MariaDB 11.8 container, run every migration with no baseline, list the tables
#   2. dump the schema of the staging copy (same schema as production; read with staging's own DB user)
#   3. keep the tables staging has and the migrations do not create
set -Eeuo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$ROOT/tests/db/baseline-schema.sql"
NET=cf-baseline-$$; DB=cf-baseline-db-$$
work="$(mktemp -d)"
cleanup() { docker rm -f "$DB" >/dev/null 2>&1 || true; docker network rm "$NET" >/dev/null 2>&1 || true; rm -rf "$work"; }
trap cleanup EXIT
docker network create "$NET" >/dev/null
docker run -d --name "$DB" --network "$NET" -e MARIADB_ROOT_PASSWORD=throwaway -e MARIADB_DATABASE=cf_ci \
    -e MARIADB_USER=cf_ci -e MARIADB_PASSWORD=throwaway mariadb:11.8 >/dev/null
until docker exec "$DB" mariadb -ucf_ci -pthrowaway -e 'select 1' cf_ci >/dev/null 2>&1; do sleep 2; done
docker run --rm --network "$NET" -v "$ROOT:/src:ro" -w /src -e CF_CI_SCRATCH_DB=1 -e CF_CI_NO_BASELINE=1 -e CF_CI_NO_SEED=1 \
    -e DB_HOST="$DB" -e DB_USER=cf_ci -e DB_PASSWORD=throwaway -e DB_NAME=cf_ci node:22-bookworm \
    node scripts/ci/migrate-from-scratch.mjs > "$work/migrate.log" 2>&1 || true
tail -n 1 "$work/migrate.log"
docker exec "$DB" mariadb -ucf_ci -pthrowaway -N -e "select table_name from information_schema.tables where table_schema='cf_ci'" | sort > "$work/migrated.txt"

set -a; . /srv/staging/certifried/.env; set +a
export MYSQL_PWD="$DB_PASSWORD"
mariadb -h "$DB_HOST" -P "${DB_PORT:-3306}" -u "$DB_USER" -N -e "select table_name from information_schema.tables where table_schema='$DB_NAME' and table_type='BASE TABLE'" "$DB_NAME" | sort > "$work/staging.txt"
comm -23 "$work/staging.txt" "$work/migrated.txt" > "$work/baseline.txt"
{ echo "-- Baseline schema for the CI database: tables that NO migration creates (made by runtime code or before"
  echo "-- migrations/ began at 037). Loaded into an EMPTY throwaway database before every migration runs, by"
  echo "-- scripts/ci/migrate-from-scratch.mjs. Schema only (no rows). Regenerate with scripts/ci/make-baseline-schema.sh."
  echo "SET FOREIGN_KEY_CHECKS=0;"
  mariadb-dump -h "$DB_HOST" -P "${DB_PORT:-3306}" -u "$DB_USER" --no-data --skip-triggers --skip-comments --skip-add-drop-table \
      --skip-set-charset --compact --single-transaction --no-tablespaces "$DB_NAME" $(cat "$work/baseline.txt") 2>/dev/null \
    | grep -vE '^/\*(M!|!40101)' | sed -E 's/ AUTO_INCREMENT=[0-9]+//; s/^CREATE TABLE `/CREATE TABLE IF NOT EXISTS `/'
  echo "SET FOREIGN_KEY_CHECKS=1;"; } > "$OUT"
unset MYSQL_PWD
echo "baseline: $(wc -l < "$work/baseline.txt") tables -> $OUT"
