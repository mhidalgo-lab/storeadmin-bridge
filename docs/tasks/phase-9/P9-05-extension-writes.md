---
id: P9-05
title: Writes declared by extensions
status: done
priority: high
depends: [P9-01]
adr: [0023]
---

## Acceptance

- [x] The manifest names every key that can be sent; existing manifests keep their digest
- [x] A switch of their own; without it the extension only reads
- [x] `extension check`, the review in the panel and the version diff show what can be changed

## Notes

- The format is in ADR-0014, "Writes". Tried live with `mage-os-rma` on Mage-OS only.
- A value hidden as customer data that changes between the preview and the send does not ask the person again: the preview says that it is
  hidden.
