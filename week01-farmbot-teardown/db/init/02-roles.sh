#!/bin/sh
# Creates one login role per service, each with only what that service does.
# Passwords come from Docker secrets mounted into the postgres container only
# for this first-run init. Runs once, on an empty data volume.
# No `set -u`: the postgres entrypoint *sources* this file if it isn't
# executable, and nounset would leak into the entrypoint's own shell.

writer_pw=$(cat /run/secrets/pg_writer_password) || exit 1
api_pw=$(cat /run/secrets/pg_api_password) || exit 1

# psql variables (:'name') quote the passwords safely; nothing is interpolated
# into SQL by the shell.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v writer_pw="$writer_pw" -v api_pw="$api_pw" <<'SQL' || exit 1
-- Worker: append readings and rejections, announce new rows. Nothing else.
CREATE ROLE rootzone_writer LOGIN PASSWORD :'writer_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE;
GRANT CONNECT ON DATABASE rootzone TO rootzone_writer;
GRANT USAGE ON SCHEMA public TO rootzone_writer;
GRANT INSERT ON readings, rejected_readings TO rootzone_writer;
-- ON CONFLICT (reading_id) needs to read the arbiter column to detect a
-- duplicate. Grant exactly that one column, not the table.
GRANT SELECT (reading_id) ON readings TO rootzone_writer;

-- API: read everything the dashboard shows, and edit only names and thresholds.
CREATE ROLE rootzone_api LOGIN PASSWORD :'api_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE;
GRANT CONNECT ON DATABASE rootzone TO rootzone_api;
GRANT USAGE ON SCHEMA public TO rootzone_api;
GRANT SELECT ON devices, readings, rejected_readings TO rootzone_api;
GRANT UPDATE (name, ph_min, ph_max, ec_min, ec_max, temp_min, temp_max, updated_at)
  ON devices TO rootzone_api;

-- Keep other roles out of this database entirely.
REVOKE CONNECT ON DATABASE rootzone FROM PUBLIC;
SQL
