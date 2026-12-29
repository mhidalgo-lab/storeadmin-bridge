---
id: P2-07
title: Hostile manifests and fuzz tests
status: doing
priority: high
depends: [P2-02]
adr: [0014]
---

## Acceptance

- [ ] Each threat of ADR-0014 with control "format" or "server" has a test
- [ ] No accepted manifest can send a request that it does not declare
- [ ] Hostile answers stay inside the envelope for every tool shape
