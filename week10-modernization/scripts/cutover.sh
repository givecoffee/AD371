#!/bin/sh
# Moves /api/inventory between the monolith and the modern service with a graceful Caddy
# reload: in-flight requests finish on the old route, new ones take the new route.
#   sh scripts/cutover.sh modern    route inventory to the inventory service
#   sh scripts/cutover.sh legacy    send it back to the monolith (see the README on when
#                                   that's safe: writes made in the new service stay there)
#   sh scripts/cutover.sh status    print which service answers /api/inventory now
set -eu
cd "$(dirname "$0")/.."
route=gateway/routes.d/inventory.caddy
gateway=${GATEWAY:-http://127.0.0.1:8080}

served_by() {
  curl -s -o /dev/null -D - "$gateway/api/inventory" | tr -d '\r' |
    awk 'tolower($1) == "x-served-by:" { print $2 }'
}

case "${1:-status}" in
  modern) cp gateway/inventory.modern.caddy "$route" ;;
  legacy) rm -f "$route" ;;
  status) echo "/api/inventory is served by: $(served_by)"; exit 0 ;;
  *) echo "usage: $0 modern|legacy|status" >&2; exit 2 ;;
esac

docker compose exec -T gateway caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
echo "/api/inventory is served by: $(served_by)"
