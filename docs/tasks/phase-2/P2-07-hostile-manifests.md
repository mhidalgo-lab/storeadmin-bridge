---
id: P2-07
title: Hostile manifests and fuzz tests
status: done
priority: high
depends: [P2-02]
adr: [0014]
---

## Acceptance

- [x] Each threat of ADR-0014 with control "format" or "server" has a test
- [x] No accepted manifest can send a request that it does not declare
- [x] Hostile answers stay inside the envelope for every tool shape
