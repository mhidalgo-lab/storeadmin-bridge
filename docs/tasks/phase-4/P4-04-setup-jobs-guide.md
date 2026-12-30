---
id: P4-04
title: Setup script, scheduled jobs, deployment guide
status: done
priority: high
depends: [P4-01]
adr: [0018]
---

## Acceptance

- [x] `pnpm cf:setup`, safe to run again, tested with a fake wrangler
- [x] First owner and a replacement admin token, without a route for them
- [x] Cron: purge and key rotation, bounded; status for admins
- [x] Deployment guide
