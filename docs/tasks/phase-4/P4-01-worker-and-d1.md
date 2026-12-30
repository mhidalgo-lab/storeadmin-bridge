---
id: P4-01
title: Worker entry, D1 driver, migrations
status: done
priority: high
depends: [P3-10]
adr: [0018]
---

## Acceptance

- [x] D1 driver that passes the storage contract suite under workerd
- [x] One start for each isolate; no promise of one request awaited in another
- [x] Shared limits of a store request in two database calls
- [x] A refused password is never sent again by another isolate
- [x] The HTTP suites, isolation included, pass unchanged on D1 under workerd
