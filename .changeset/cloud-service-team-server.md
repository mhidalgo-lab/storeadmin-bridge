---
"storeadmin-bridge": minor
---

The team server connects stores on Adobe Commerce as a Cloud Service too, **experimental** as well: a server-to-server credential for
shared workspaces, and for personal ones each member signs in with their Adobe ID. The database gets a migration.

On Cloudflare, the logs that Cloudflare writes for each request are now off: they hold whole addresses and headers, and so sign-in codes
and tokens. Run `pnpm cf:setup` again. If you set `observability` yourself, change it as the guide says.
