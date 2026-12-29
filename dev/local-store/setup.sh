#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Builds and starts the local store. Safe to run again. Passwords are generated into .env (gitignored).
set -eu
cd "$(dirname "$0")"
umask 077
if [ ! -f .env ]; then
  printf 'STORE_PORT=8480\nDB_PASSWORD=%s\nADMIN_PASSWORD=%s\n' \
    "$(openssl rand -hex 16)" "A1$(openssl rand -hex 12)" > .env
fi
docker compose up -d db search &
docker compose build --quiet php
docker compose run --rm --no-deps -T php sh /opt/store/code.sh
wait
docker compose up -d --wait db search
docker compose run --rm -T php sh /opt/store/install.sh > .env.credentials.new
mv .env.credentials.new .env.credentials
docker compose up -d
. ./.env
echo "Store: http://localhost:${STORE_PORT}/  Admin: /admin (user admin, password in .env)"
