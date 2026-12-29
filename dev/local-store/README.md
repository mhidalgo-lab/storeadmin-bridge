# Local store

A throwaway Mage-OS 4.2.0 store (Magento Open Source 2.4.9) for development, with the three modules of task P0-05:
Cron Job Manager, Magefan Blog and Mage-OS RMA (part of Mage-OS). It holds no real data and listens on loopback only.

Mage-OS needs no marketplace keys. It is not Adobe Commerce: B2B, staging and other paid features are missing.

```sh
./setup.sh                  # build, install and start; safe to run again
node check.ts               # read-only: signed requests, bearer token, module routes, schema size
docker compose stop         # stop it (about 2 GB of memory while running)
docker compose down -v      # delete it with all its data
```

Needs Docker. `.env` (passwords) and `.env.credentials` (an integration with every permission) are generated and
gitignored. Two-factor login stays on, as in a real store.
