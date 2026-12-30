---
id: P4-03
title: Limits, budgets and CPU benchmark, extensions included
status: done
priority: high
depends: [P4-02]
adr: [0018]
---

## Acceptance

- [x] `SAB_PLAN` presets derived from measured costs; a test fails when a cost grows
- [x] The heaviest call allowed stays within the limits of its plan
- [x] CPU benchmark with and without extensions, results in the reference
