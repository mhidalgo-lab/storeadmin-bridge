---
id: P9-02
title: Wave 1: order comments, shipments and tracking
status: done
priority: high
depends: [P9-01]
adr: [0023]
---

## Acceptance

- [x] `add_order_comment`, `create_shipment`, `add_shipment_tracking`
- [x] No e-mail to a customer without a box of its own; a shipment says that it cannot be undone
- [x] Checked on Mage-OS 4.2 and Adobe Commerce 2.4.9

## Notes

- A shipment never sends more than is left, a bundle goes alone or by its parts, and the parts are named without the bundle (measured on
  both stores).
- A comment sends the present status along, because older versions clear it otherwise.
- With no `source_code` the store chooses the source, and the approval does not name it.
