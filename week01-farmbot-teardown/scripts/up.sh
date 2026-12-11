#!/bin/sh
# Build and start rootzone with images tagged by the current git commit.
# Usage: sh scripts/up.sh            (whole stack)
#        sh scripts/up.sh rabbitmq   (just some services)
set -eu
cd "$(dirname "$0")/.."

[ -f secrets/rmq_definitions.json ] || node scripts/init-secrets.mjs

GIT_SHA=$(git rev-parse --short HEAD 2>/dev/null || echo dev)
git diff --quiet HEAD -- . 2>/dev/null || GIT_SHA="$GIT_SHA-dirty"
export GIT_SHA

echo "Building rootzone:$GIT_SHA"
docker compose build
docker compose up -d "$@"
docker compose ps
