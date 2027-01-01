---
id: P10-03
title: Query cache, Admin deep links
status: done
priority: medium
depends: [P7-09]
adr: [0025, 0026]
---

## Acceptance

- [x] Off by default; what may be cached is declared on the operation
- [x] No entry is shared between credentials, and a refused one drops its entries
- [x] Planning, checks and read-back of a write always ask the store
- [x] Links only where the address of the Admin is set; page paths checked on both local stores

## Notes

- ADR-0025 lists the cached operations, ADR-0026 the page paths and how each was checked.
- Page paths were read in the controllers of both local stores. Not opened in a signed-in browser: to verify, with the ids of
  price rules and CMS records under Content Staging. The Cloud Service Admin was not looked at.
- Not measured: CPU of the cache on the Free plan. Not tried: the shared tier on a real Cloudflare account.
