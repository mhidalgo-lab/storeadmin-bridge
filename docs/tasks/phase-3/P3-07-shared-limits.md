---
id: P3-07
title: Shared upstream limits per credential
status: done
priority: high
depends: [P3-01]
adr: [0010, 0016]
---

## Acceptance

- [x] Requests in flight across processes, with a share for each person
- [x] A shared pause after `Retry-After`
- [x] Refused when the limits cannot be read
