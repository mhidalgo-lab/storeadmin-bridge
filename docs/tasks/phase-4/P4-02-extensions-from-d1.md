---
id: P4-02
title: Extensions from D1, with completed parses cached by digest
status: in-progress
priority: high
depends: [P4-01]
adr: [0018]
---

## Acceptance

- [ ] All extensions of a workspace read in one query
- [ ] Only completed parses kept, by digest; a digest that does not match is refused
- [ ] An extension tool works end to end under workerd
- [ ] Bundled extensions known to the Worker, checked against their files
