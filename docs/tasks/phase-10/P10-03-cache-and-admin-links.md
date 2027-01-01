---
id: P10-03
title: Query cache, Admin deep links
status: todo
priority: medium
depends: [P7-09]
adr: [0025, 0026]
---

## Acceptance

- [ ] Off by default; what may be cached is declared on the operation
- [ ] No entry is shared between credentials, and a refused one drops its entries
- [ ] Planning, checks and read-back of a write always ask the store
- [ ] Links only where the address of the Admin is set; page paths checked on both local stores
