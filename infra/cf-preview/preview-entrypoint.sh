#!/bin/bash
# SPDX-FileCopyrightText: syuilo and misskey-project
# SPDX-License-Identifier: AGPL-3.0-only

set -eu

pg_data=/var/lib/camp-preview/pgdata
redis_data=/var/lib/camp-preview/redis
pg_bin=$(printf '%s\n' /usr/lib/postgresql/*/bin | sort -V | tail -n 1)
app_pid=
vault_pid=
assets_pid=
seed_pid=
pg_started=0
redis_started=0
preview_lib=/usr/local/lib/camp-preview
ready=/run/camp-preview/ready
assets_dir=/var/lib/camp-preview/assets-public
assets_ref=master
assets_marker=/var/lib/camp-preview/assets-synced
# Article preview uses the companion asset PR revision.
case "${CAMP_PREVIEW_URL:-}" in
    https://pr58-trekker-camp-preview.hepudding.workers.dev)
        assets_ref=e9aca776c6c1aa17f9870ecbf2698c5a6e34d1e1
        assets_marker="$assets_marker-$assets_ref"
        ;;
esac

# Invoked by the EXIT trap on startup failures and signals.
# shellcheck disable=SC2329
cleanup() {
    trap '' TERM INT
    rm -f "$ready"
    if [ -n "$seed_pid" ]; then
        kill -TERM "$seed_pid" 2>/dev/null || true
        wait "$seed_pid" 2>/dev/null || true
    fi
    if [ -n "$assets_pid" ]; then
        kill -TERM "$assets_pid" 2>/dev/null || true
        wait "$assets_pid" 2>/dev/null || true
    fi
    if [ -n "$app_pid" ]; then
        kill -TERM "$app_pid" 2>/dev/null || true
        wait "$app_pid" 2>/dev/null || true
    fi
    if [ -n "$vault_pid" ]; then
        kill -TERM "$vault_pid" 2>/dev/null || true
        wait "$vault_pid" 2>/dev/null || true
    fi
    if [ "$redis_started" = 1 ]; then
        redis-cli -h 127.0.0.1 -p 6379 shutdown nosave || true
    fi
    if [ "$pg_started" = 1 ]; then
        runuser -u postgres -- "$pg_bin/pg_ctl" -D "$pg_data" -m fast -w stop || true
    fi
}
trap 'cleanup' EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

install -d -m 0755 /run/camp-preview
install -d -m 0700 /var/lib/camp-preview/bootstrap
rm -f "$ready"

sync_private_assets() {
    local token="${CAMP_ASSETS_TOKEN:-}"
    local stage=""
    unset CAMP_ASSETS_TOKEN
    if [ -z "$token" ] || [ -f "$assets_marker" ]; then
        return 0
    fi
    case "$token" in
        *[$'\r\n"\\']*)
            echo 'Warning: invalid CAMP_ASSETS_TOKEN format; continuing with public fallback assets.' >&2
            return 0
            ;;
    esac
    stage=$(mktemp -d /var/lib/camp-preview/assets-stage.XXXXXX)
    if (
        set -o pipefail
        printf 'header = "Authorization: Bearer %s"\n' "$token" \
            | curl --fail --silent --show-error --location --max-time 60 \
                -H 'Accept: application/vnd.github+json' \
                -H 'X-GitHub-Api-Version: 2022-11-28' \
                -H 'User-Agent: trekker-camp-preview' \
                -K - "https://api.github.com/repos/stellasora-cafe/trekker-camp-assets/tarball/$assets_ref" \
            | tar -xz -C "$stage" --strip-components=2 --no-same-owner --no-same-permissions --wildcards '*/public/*'
    ); then
        chmod -R a+rX "$stage"
        chown -R misskey:misskey "$stage"
        rm -rf "${assets_dir}.old"
        if [ -d "$assets_dir" ]; then
            mv "$assets_dir" "${assets_dir}.old"
        fi
        mv "$stage" "$assets_dir"
        rm -rf "${assets_dir}.old"
        touch "$assets_marker"
    else
        rm -rf "$stage"
        echo 'Warning: private assets sync failed; continuing with public fallback assets.' >&2
    fi
}

if [ -n "${CAMP_ASSETS_TOKEN:-}" ] && [ ! -f "$assets_marker" ]; then
    sync_private_assets &
    assets_pid=$!
fi
unset CAMP_ASSETS_TOKEN

export CAMP_PREVIEW_URL="${CAMP_PREVIEW_URL:-https://pr0-trekker-camp-preview.hepudding.workers.dev}"
export HEARTLINK_VAULT_VPS_URL="${HEARTLINK_VAULT_VPS_URL:-http://127.0.0.1:8788}"
export HEARTLINK_VAULT_CF_URL="${HEARTLINK_VAULT_CF_URL:-http://127.0.0.1:8789}"
export HEARTLINK_VAULT_VERCEL_URL="${HEARTLINK_VAULT_VERCEL_URL:-http://127.0.0.1:8790}"
export HEARTLINK_FILES_DIR="${HEARTLINK_FILES_DIR:-/var/lib/camp-preview/heartlink-files}"
heartlink_env=$(CAMP_PREVIEW_APP_DIR=/misskey node "$preview_lib/preview-heartlink-keys.mjs" env)
while IFS='=' read -r name value; do
    if [ -z "${!name:-}" ]; then
        export "$name=$value"
    fi
done <<< "$heartlink_env"
unset heartlink_env

setpriv --reuid=misskey --regid=misskey --init-groups \
    env -u PREVIEW_ADMIN_PASSWORD -u CAMP_PREVIEW_SETUP_PASSWORD node "$preview_lib/preview-vault-nodes.mjs" &
vault_pid=$!

if [ ! -s "$pg_data/PG_VERSION" ]; then
    runuser -u postgres -- "$pg_bin/initdb" -D "$pg_data" \
        --encoding=UTF8 --locale=C.UTF-8 --auth-local=trust --auth-host=scram-sha-256
fi

pg_started=1
runuser -u postgres -- "$pg_bin/pg_ctl" -D "$pg_data" -l "$pg_data/server.log" -w start \
    -o "-h 127.0.0.1 -p 5432 -k $pg_data -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c shared_buffers=128MB -c max_connections=100"

pg_sql() {
    runuser -u postgres -- "$pg_bin/psql" -X -h "$pg_data" -p 5432 -v ON_ERROR_STOP=1 "$@"
}

pg_sql -d postgres <<'SQL'
SELECT 'CREATE ROLE misskey LOGIN PASSWORD ''preview'''
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'misskey') \gexec
SELECT 'CREATE DATABASE misskey OWNER misskey'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'misskey') \gexec
SQL

redis_started=1
runuser -u redis -- redis-server --bind 127.0.0.1 --port 6379 \
    --daemonize yes --dir "$redis_data" --pidfile "$redis_data/redis.pid" \
    --save "" --appendonly no --maxmemory 256mb --maxmemory-policy noeviction

CAMP_PREVIEW_SETUP_PASSWORD=${CAMP_PREVIEW_SETUP_PASSWORD:-$(node -p "require('node:crypto').randomBytes(24).toString('hex')")}
export CAMP_PREVIEW_SETUP_PASSWORD
cd /misskey
(
    umask 077
    node --input-type=module <<'JS'
import { writeFileSync } from 'node:fs';

const origin = new URL(process.env.CAMP_PREVIEW_URL);
if (origin.protocol !== 'https:' && origin.protocol !== 'http:') {
    throw new Error('CAMP_PREVIEW_URL must use HTTP or HTTPS');
}
writeFileSync('.config/default.yml', `url: ${JSON.stringify(origin.origin)}
port: 3000
setupPassword: ${JSON.stringify(process.env.CAMP_PREVIEW_SETUP_PASSWORD)}
db:
  host: 127.0.0.1
  port: 5432
  db: misskey
  user: misskey
  pass: preview
redis:
  host: 127.0.0.1
  port: 6379
id: aidx
`);
JS
)
chown misskey:misskey .config/default.yml
# Apply the schema before setting the instance's remote-file policy in meta.
# The standard launcher then checks migrations before starting the web server.
(
    cd packages/backend
    exec setpriv --reuid=misskey --regid=misskey --init-groups \
        env -u PREVIEW_ADMIN_PASSWORD -u CAMP_PREVIEW_SETUP_PASSWORD -u CAMP_PREVIEW_HEARTLINK_SEED \
        HOME=/misskey USER=misskey LOGNAME=misskey \
        node node_modules/typeorm/cli.js migration:run -d ormconfig.js
) &
app_pid=$!
wait "$app_pid"
app_pid=

pg_sql -d misskey <<'SQL'
ALTER TABLE meta ALTER COLUMN "proxyRemoteFiles" SET DEFAULT false;
UPDATE meta SET "proxyRemoteFiles" = false WHERE "proxyRemoteFiles";
UPDATE meta SET "disableRegistration" = true WHERE NOT "disableRegistration";
SQL
existing_root=$(pg_sql -At -d misskey -c 'SELECT "rootUserId" FROM meta LIMIT 1')

if [ -n "$assets_pid" ]; then
    wait "$assets_pid" || true
    assets_pid=
fi

setpriv --reuid=misskey --regid=misskey --init-groups \
    env -u PREVIEW_ADMIN_PASSWORD -u CAMP_PREVIEW_SETUP_PASSWORD -u CAMP_PREVIEW_HEARTLINK_SEED \
    HOME=/misskey USER=misskey LOGNAME=misskey node scripts/start.mjs --migrate &
app_pid=$!
PREVIEW_EXISTING_ROOT_ID="$existing_root" node "$preview_lib/preview-admin.mjs" &
seed_pid=$!
wait "$seed_pid"
seed_pid=
kill -0 "$app_pid" "$vault_pid"

status=0
wait -n "$app_pid" "$vault_pid" || status=$?
exit "$status"
