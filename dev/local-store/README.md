# Local store

A throwaway Mage-OS 4.2.0 store (Magento Open Source 2.4.9) for development, with the three modules of task P0-05:
Cron Job Manager, Magefan Blog and Mage-OS RMA (part of Mage-OS). It holds no real data and listens on loopback only.

Mage-OS needs no marketplace keys. It is not Adobe Commerce: B2B, staging and other paid features are missing.

```sh
./setup.sh                  # build, install and start on port 8480; safe to run again
node seed.ts                # one invented order and return 
for s in seed-*.ts; do node $s; done  # what the optional packs read; only seed*.ts write
node try.ts <tool> '<json>'  # one tool from the source; --customer-data and --website=<code> change the connection
node write.ts <tool> '<json>' # a tool that changes something; sends only with --approve
node writes-check.ts         # every such tool, read back; restores its products, orders stay
node permissions-check.ts    # after `pnpm build`: each pack with only the permissions of the guide
node personal-login-check.ts # after `pnpm build`: a personal store login with a one-time code, through the panel
node check.ts               # read-only: signed requests, bearer token, module routes, schema size
docker compose stop         # stop it (about 1.6 GB of memory while running)
docker compose down -v      # delete it with all its data
```

## Adobe Commerce

The same with Adobe Commerce 2.4.9 and B2B, on port 8481. It needs a `repo.magento.com` login in a Composer `auth.json`.
Only that login is read; it is piped into the download container and not stored.

```sh
ADOBE_AUTH_JSON=/path/to/auth.json ./setup.sh commerce
node check.ts commerce
docker compose --env-file .env.commerce stop
```

Adobe Commerce is licensed software: never commit or share its code, its schema or a copy of the volumes.

Needs Docker, `jq` and `openssl`. The `.env*` files (passwords, and an integration with every permission) are generated
and gitignored. Two-factor login stays on, as in a real store.
