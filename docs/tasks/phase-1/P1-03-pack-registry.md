---
id: P1-03
title: Pack registry
status: done
priority: high
depends: [P0-06, P1-07]
adr: [0003]
---

Built-in packs use the same registration path extensions will use, so phase 2 adds a source of tools, not a second
system. In `mirakl-bridge` the groups are a fixed list in code; here they are registered.

## Acceptance

- [x] A pack name in the configuration that does not exist stops the start
- [x] A pack has id, title, default on/off, requirements and tools
- [x] Selection by connection: a pack that is off is neither listed nor callable
- [x] Ids are reserved, names cannot collide, and the lints apply to every source
- [x] Budget for the size of the tool list, tested with the default packs
