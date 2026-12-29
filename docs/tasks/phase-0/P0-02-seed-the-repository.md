---
id: P0-02
title: Seed the repository from mirakl-bridge
status: done
priority: high
depends: [P0-01]
adr: [0001]
---

## Acceptance

- [x] Only the parts phase 1 needs are imported (ADR-0001), without Mirakl tools, operations or client; source commit recorded
- [x] Names, prefix, NOTICE and disclaimer changed; a check fails on leftover Mirakl names
- [x] AGENTS.md, LESSONS-LEARNED and the inherited ADRs carried over and renumbered after 0004
- [x] Lint, type check, tests, stdio smoke and package check pass with `whoami` as the only tool
