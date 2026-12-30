---
id: P4-01
title: Worker entry, D1 driver, migrations
status: in-progress
priority: high
depends: [P3-10]
adr: [0018]
---

## Acceptance

- [ ] D1 driver that passes the storage contract suite under workerd
- [ ] One start for each isolate; no promise of one request awaited in another
- [ ] Shared limits of a store request in two database calls
- [ ] A refused password is never sent again by another isolate
- [ ] The HTTP suites, isolation included, pass unchanged on D1 under workerd
