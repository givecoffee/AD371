#!/bin/sh
# Runs once, as the postgres superuser, when the legacy data volume is first created.
#   legacy_app  what the monolith logs in as: reads and writes its own rows
#   legacy_cdc  what the sync worker logs in as: reads the outbox and the inventory
#               snapshot, and may only mark outbox rows as published
set -eu
read_secret() {
  value=$(cat "/run/secrets/$1") || { echo "01-roles.sh: can't read /run/secrets/$1" >&2; exit 1; }
  [ -n "$value" ] || { echo "01-roles.sh: /run/secrets/$1 is empty" >&2; exit 1; }
  printf '%s' "$value"
}
app_pw=$(read_secret legacy_app_password)
cdc_pw=$(read_secret legacy_cdc_password)

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v app_pw="$app_pw" -v cdc_pw="$cdc_pw" <<'SQL'
CREATE ROLE legacy_app LOGIN PASSWORD :'app_pw' CONNECTION LIMIT 20;
CREATE ROLE legacy_cdc LOGIN PASSWORD :'cdc_pw' CONNECTION LIMIT 5;
REVOKE ALL ON DATABASE farmstand FROM PUBLIC;
GRANT CONNECT ON DATABASE farmstand TO legacy_app, legacy_cdc;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SQL
