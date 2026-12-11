#!/bin/sh
# Creates the database passwords as files in ./secrets (gitignored). Safe to re-run:
# existing files are kept, because Postgres only reads them when its volume is created.
# The folder is 0700; the files are 0644 because Compose mounts secrets with the host's
# permissions and the containers read them as their own non-root users.
set -eu
cd "$(dirname "$0")/.."
umask 077
mkdir -p secrets
chmod 700 secrets
for name in legacy_db_superuser_password legacy_app_password legacy_cdc_password \
  inventory_db_superuser_password inventory_app_password inventory_sync_password; do
  if [ ! -s "secrets/$name" ]; then
    openssl rand -hex 24 > "secrets/$name"
    echo "created secrets/$name"
  fi
  chmod 644 "secrets/$name"
done
