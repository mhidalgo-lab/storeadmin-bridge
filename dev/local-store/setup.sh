#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Builds and starts a local store. Safe to run again. Passwords are generated into gitignored .env files.
#   ./setup.sh            Mage-OS on port 8480
#   ./setup.sh commerce   Adobe Commerce with B2B on port 8481; ADOBE_AUTH_JSON names a Composer auth.json
set -eu
cd "$(dirname "$0")"
umask 077
edition="${1:-mageos}"
case "$edition" in
  mageos) env=.env project=storeadmin-local port=8480 ;;
  commerce) env=.env.commerce project=storeadmin-commerce port=8481
    : "${ADOBE_AUTH_JSON:?set it to a Composer auth.json with a repo.magento.com login}" ;;
  *) echo "usage: ./setup.sh [mageos|commerce]" >&2; exit 2 ;;
esac
if [ ! -f "$env" ]; then
  printf 'PROJECT=%s\nEDITION=%s\nSTORE_PORT=%s\nDB_PASSWORD=%s\nADMIN_PASSWORD=%s\n' "$project" "$edition" "$port" \
    "$(openssl rand -hex 16)" "A1$(openssl rand -hex 12)" > "$env"
fi
dc() { docker compose --env-file "$env" "$@"; }
# Only the one login the download needs, and only through a pipe.
login() {
  [ "$edition" = commerce ] || return 0
  jq -ce '{"http-basic": {"repo.magento.com": (."http-basic"."repo.magento.com" // error("no repo.magento.com login"))}}' \
    "$ADOBE_AUTH_JSON"
}
dc up -d db search &
dc build --quiet php
login | dc run --rm --no-deps -T php sh /opt/store/code.sh
wait
dc up -d --wait db search
dc run --rm -T php sh /opt/store/install.sh > "$env.credentials.new" < /dev/null
mv "$env.credentials.new" "$env.credentials"
dc up -d
echo "Store: http://localhost:${port}/  Admin: /admin (user admin, password in $env)"
