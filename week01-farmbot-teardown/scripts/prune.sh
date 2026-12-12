#!/bin/sh
# Deletes readings and rejected messages older than KEEP_DAYS (default 7).
# Three tanks every 2 seconds is about 130,000 rows a day, and the dashboard
# never shows more than 24 hours, so a server that runs for months needs this.
# Usage, from week01-farmbot-teardown:  sh scripts/prune.sh
#         KEEP_DAYS=2 sh scripts/prune.sh
set -eu
cd "$(dirname "$0")/.."

days="${KEEP_DAYS:-7}"
case "$days" in
  "" | *[!0-9]* | 0) echo "KEEP_DAYS must be a whole number of days, 1 or more" >&2; exit 1 ;;
esac

# Runs as the superuser over the container's local socket; the API and worker
# roles can't delete history, on purpose.
docker compose exec -T postgres psql -U postgres -d rootzone -v ON_ERROR_STOP=1 -v days="$days" <<'SQL'
DELETE FROM readings WHERE measured_at < now() - make_interval(days => :days);
DELETE FROM rejected_readings WHERE received_at < now() - make_interval(days => :days);
SQL
