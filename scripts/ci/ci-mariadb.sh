#!/usr/bin/env bash
# scripts/ci/ci-mariadb.sh: a throwaway MariaDB 11.8 INSIDE the CI job container (job "db").
# The rootless runner's service containers cannot be reached by name (EAI_AGAIN on 2026-11-21), so the server runs
# in the job itself: MariaDB's own Debian repository (signing key fingerprint checked), data in /tmp, loopback
# only, gone when the job ends. Creates database cf_ci and user cf_ci with the password in $DB_PASSWORD.
set -Eeuo pipefail
FPR=177F4010FE56CA3336300305F1656F24C74CD1D8   # MariaDB package signing key
export DEBIAN_FRONTEND=noninteractive
install -d -m 755 /etc/apt/keyrings
# the key may come from the CI dependency cache (scripts/ci/ci-cache.mjs); it is fingerprint-checked either way
if ! gpg --show-keys --with-colons /etc/apt/keyrings/mariadb.pgp 2>/dev/null | awk -F: '/^fpr/{print $10}' | grep -qx "$FPR"; then
    curl -fsSL -o /etc/apt/keyrings/mariadb.pgp https://mariadb.org/mariadb_release_signing_key.pgp
fi
gpg --show-keys --with-colons /etc/apt/keyrings/mariadb.pgp | awk -F: '/^fpr/{print $10}' | grep -qx "$FPR" \
    || { echo "ci-mariadb: signing key fingerprint mismatch"; exit 1; }
echo "deb [signed-by=/etc/apt/keyrings/mariadb.pgp] https://deb.mariadb.org/11.8/debian bookworm main" > /etc/apt/sources.list.d/mariadb.list
apt-get update -qq
apt-get install -y -qq --no-install-recommends mariadb-server mariadb-client >/dev/null
d=/tmp/cf-ci-mariadb; mkdir -p "$d"
mariadb-install-db --user=root --datadir="$d/data" --auth-root-authentication-method=socket >/dev/null
( mariadbd --user=root --datadir="$d/data" --socket="$d/sock" --pid-file="$d/pid" --port="${DB_PORT:-3306}" --bind-address=127.0.0.1 \
    --skip-name-resolve --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci \
    --innodb-buffer-pool-size=512M --innodb-flush-log-at-trx-commit=0 --log-error="$d/error.log" & )
for _ in $(seq 1 60); do mariadb --socket="$d/sock" -uroot -e 'select 1' >/dev/null 2>&1 && break; sleep 1; done
mariadb --socket="$d/sock" -uroot -e "CREATE DATABASE IF NOT EXISTS ${DB_NAME:-cf_ci};
    CREATE USER IF NOT EXISTS '${DB_USER:-cf_ci}'@'127.0.0.1' IDENTIFIED BY '${DB_PASSWORD}';
    GRANT ALL ON ${DB_NAME:-cf_ci}.* TO '${DB_USER:-cf_ci}'@'127.0.0.1';
    GRANT ALL ON \`cf\_ci\_%\`.* TO '${DB_USER:-cf_ci}'@'127.0.0.1';"   # the copies for run-test-files.sh's lanes
mariadb --socket="$d/sock" -uroot -N -e 'select version()'
