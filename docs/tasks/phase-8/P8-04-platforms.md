---
id: P8-04
title: Packs and extensions declare the platforms they support
status: done
priority: medium
depends: [P8-01]
adr: [0022]
---

## Acceptance

- [x] Operations and extension manifests name their platforms; the digest of existing manifests does not change
- [x] A tool of another platform is not offered, and `whoami`, `doctor` and the panel say why
- [x] Nothing is sent for an operation of another platform
