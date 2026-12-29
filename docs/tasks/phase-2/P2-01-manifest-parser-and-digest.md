---
id: P2-01
title: Manifest parser, validation and version digest
status: done
priority: high
depends: [P1-06]
adr: [0014, 0015]
---

## Acceptance

- [x] YAML read as plain data only: no aliases, anchors, tags, repeated keys or second document
- [x] Digest of the data, the same whatever the layout
- [x] Every refusal of the format has a test
