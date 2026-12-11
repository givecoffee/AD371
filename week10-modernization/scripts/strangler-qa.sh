#!/bin/sh
# End-to-end checks for the running stack. Start it first with `docker compose up -d --wait`.
# Each check prints PASS or FAIL; the script exits 1 if any check failed.
#   sh scripts/strangler-qa.sh
set -u
cd "$(dirname "$0")/.."
G=${GATEWAY:-http://127.0.0.1:8080}
failures=0

pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; failures=$((failures + 1)); }
check() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (expected $3, got $2)"; fi; }

served_by() { curl -s -o /dev/null -D - "$G$1" | tr -d '\r' | awk 'tolower($1)=="x-served-by:"{print $2}'; }
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
legacy_sql() { docker compose exec -T legacy-db psql -U postgres -d farmstand -Atc "$1"; }
modern_sql() { docker compose exec -T inventory-db psql -U postgres -d inventory -Atc "$1"; }

echo "== 1. Start from the monolith"
sh scripts/cutover.sh legacy >/dev/null 2>&1
for path in /api/users /api/orders /api/inventory; do
  check "$path is answered by the monolith" "$(served_by "$path")" "legacy-monolith"
done
check "dashboard is served from the same origin" "$(status "$G/")" "200"

echo "== 2. Backfill matches the monolith"
# Wait for the worker to drain anything outstanding, then compare stock row by row.
i=0
while [ "$(legacy_sql 'select count(*) from outbox where published_at is null')" != "0" ] && [ $i -lt 20 ]; do
  sleep 0.5; i=$((i + 1))
done
legacy_rows=$(legacy_sql "select sku, qty_on_hand from inventory order by sku")
modern_rows=$(modern_sql "select sku, on_hand - oversold from item order by sku")
check "every sku nets to the same stock in both databases" "$modern_rows" "$legacy_rows"

echo "== 3. A legacy order reaches the new service"
before=$(modern_sql "select on_hand from item where sku = 'SEED-GHO-4'")
code=$(status -X POST "$G/api/orders" -H 'Content-Type: application/json' \
  -d '{"user_id":2,"lines":[{"sku":"SEED-GHO-4","qty":2}]}')
check "order placed through the monolith" "$code" "201"
expected=$((before - 2))
i=0
after=$before
while [ "$after" != "$expected" ] && [ $i -lt 20 ]; do
  sleep 0.5; i=$((i + 1))
  after=$(modern_sql "select on_hand from item where sku = 'SEED-GHO-4'")
done
check "new service stock dropped by 2 within 10 s" "$after" "$expected"

echo "== 4. Cut over under load"
load=$(mktemp)
(
  n=0
  while [ $n -lt 200 ]; do
    curl -s -o /dev/null -w '%{http_code}\n' "$G/api/inventory"
    n=$((n + 1))
  done
) >"$load" &
loader=$!
sleep 1
sh scripts/cutover.sh modern >/dev/null 2>&1
wait $loader
bad=$(grep -vc '^200$' "$load")
rm -f "$load"
check "requests that failed during the cutover" "$bad" "0"
check "/api/inventory now goes to the new service" "$(served_by /api/inventory)" "modern-inventory"
check "/api/users still goes to the monolith" "$(served_by /api/users)" "legacy-monolith"

echo "== 5. The new service validates input"
check "a zero delta is refused" "$(status -X POST "$G/api/inventory/SEED-HAB-4/adjustments" \
  -H 'Content-Type: application/json' -d '{"delta":0,"reason":"count"}')" "400"
check "selling more than is on hand is refused" "$(status -X POST "$G/api/inventory/SEED-HAB-4/adjustments" \
  -H 'Content-Type: application/json' -d '{"delta":-100000,"reason":"count"}')" "400"
check "overselling within limits is a conflict" "$(status -X POST "$G/api/inventory/SEED-HAB-4/adjustments" \
  -H 'Content-Type: application/json' -d '{"delta":-9999,"reason":"count"}')" "409"
check "non-JSON is refused" "$(status -X POST "$G/api/inventory/SEED-HAB-4/adjustments" \
  -H 'Content-Type: text/plain' -d 'delta=1')" "415"

echo "== 6. Fault isolation: stop the monolith"
docker compose stop legacy >/dev/null 2>&1
check "inventory still answers" "$(status "$G/api/inventory")" "200"
check "users fails cleanly" "$(status "$G/api/users")" "502"
type=$(curl -s -o /dev/null -w '%{content_type}' "$G/api/orders")
check "the failure is a JSON problem, not a hang" "$type" "application/problem+json"
slow=$(curl -s -o /dev/null -w '%{time_total}' "$G/api/orders" | awk '{print ($1 < 1.0) ? "fast" : "slow"}')
check "the failure comes back in under a second" "$slow" "fast"
check "dashboard still loads" "$(status "$G/")" "200"

echo "== 7. Recover, then roll back"
docker compose start legacy >/dev/null 2>&1
i=0
while [ "$(status "$G/api/users")" != "200" ] && [ $i -lt 60 ]; do sleep 0.5; i=$((i + 1)); done
check "monolith answers again" "$(status "$G/api/users")" "200"
sh scripts/cutover.sh legacy >/dev/null 2>&1
check "rollback sends inventory back to the monolith" "$(served_by /api/inventory)" "legacy-monolith"

echo
if [ "$failures" -eq 0 ]; then echo "All checks passed."; else echo "$failures check(s) failed."; exit 1; fi
