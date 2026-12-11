#!/bin/sh
# Runs the worker and API integration tests against a throwaway Postgres that
# gets the same db/init scripts as the real stack. Bound to 127.0.0.1 only,
# removed afterwards. Needs Docker and ./secrets (npm run secrets).
set -eu
cd "$(dirname "$0")/.."
# Git Bash / MSYS on Windows: give Docker a Windows path (C:/...) and stop the
# shell rewriting container paths like /run/secrets. Both are no-ops on macOS/Linux.
export MSYS_NO_PATHCONV=1
HOSTDIR=$(pwd -W 2>/dev/null || pwd)
[ -f secrets/pg_superuser_password ] || node scripts/init-secrets.mjs

NAME=rootzone-test-db
PORT=55432
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" -p 127.0.0.1:$PORT:5432 \
  -e POSTGRES_DB=rootzone -e POSTGRES_USER=postgres \
  -e POSTGRES_PASSWORD_FILE=/run/secrets/pg_superuser_password \
  -v "$HOSTDIR/secrets/pg_superuser_password:/run/secrets/pg_superuser_password:ro" \
  -v "$HOSTDIR/secrets/pg_writer_password:/run/secrets/pg_writer_password:ro" \
  -v "$HOSTDIR/secrets/pg_api_password:/run/secrets/pg_api_password:ro" \
  -v "$HOSTDIR/db/init:/docker-entrypoint-initdb.d:ro" \
  postgres:18-alpine >/dev/null
trap 'docker rm -f "$NAME" >/dev/null 2>&1' EXIT

printf "Waiting for Postgres"
# pg_isready can pass during the init run, so wait for the roles to exist.
until docker exec "$NAME" psql -U postgres -d rootzone -tAc "SELECT 1 FROM pg_roles WHERE rolname='rootzone_api'" 2>/dev/null | grep -q 1; do
  printf "."; sleep 1
done
sleep 2; echo

SU=$(cat secrets/pg_superuser_password)
W=$(cat secrets/pg_writer_password)
A=$(cat secrets/pg_api_password)
TEST_ADMIN_URL="postgres://postgres:$SU@127.0.0.1:$PORT/rootzone" \
TEST_WRITER_URL="postgres://rootzone_writer:$W@127.0.0.1:$PORT/rootzone" \
TEST_API_URL="postgres://rootzone_api:$A@127.0.0.1:$PORT/rootzone" \
  npx vitest run
