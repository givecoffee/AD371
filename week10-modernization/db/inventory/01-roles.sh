#!/bin/sh
# Runs once, as the postgres superuser, when the inventory data volume is first created.
#   inventory_app   what the inventory service logs in as: reads items, changes stock
#   inventory_sync  what the sync worker logs in as: backfills items and applies events
set -eu
read_secret() {
  value=$(cat "/run/secrets/$1") || { echo "01-roles.sh: can't read /run/secrets/$1" >&2; exit 1; }
  [ -n "$value" ] || { echo "01-roles.sh: /run/secrets/$1 is empty" >&2; exit 1; }
  printf '%s' "$value"
}
app_pw=$(read_secret inventory_app_password)
sync_pw=$(read_secret inventory_sync_password)

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v app_pw="$app_pw" -v sync_pw="$sync_pw" <<'SQL'
CREATE ROLE inventory_app  LOGIN PASSWORD :'app_pw'  CONNECTION LIMIT 20;
CREATE ROLE inventory_sync LOGIN PASSWORD :'sync_pw' CONNECTION LIMIT 5;
REVOKE ALL ON DATABASE inventory FROM PUBLIC;
GRANT CONNECT ON DATABASE inventory TO inventory_app, inventory_sync;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SQL
