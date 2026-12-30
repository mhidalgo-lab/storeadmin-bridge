---
id: P4-02
title: Extensions from D1, with completed parses cached by digest
status: done
priority: high
depends: [P4-01]
adr: [0018]
---

## Acceptance

- [x] All extensions of a workspace read in one query
- [x] Only completed parses kept, by digest; a digest that does not match is refused
- [x] An extension tool works end to end under workerd
- [x] Bundled extensions known to the Worker, checked against their files
