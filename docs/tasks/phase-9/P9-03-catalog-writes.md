---
id: P9-03
title: Wave 2: one product's stock, price, status or content
status: done
priority: high
depends: [P9-01]
adr: [0023]
---

## Acceptance

- [x] `update_stock`, `update_price`, `update_product`
- [x] Nothing but what was asked changes, in any scope, or the preview says what does
- [x] Checked on Mage-OS 4.2 and Adobe Commerce 2.4.9

## Notes

- `update_stock` and `update_price` declare two write operations, of which the plan picks one (`alternatives` in the registry).
- The special price of a bundle is a percentage, so it is refused.
- Not tried on a real store: one without inventory sources (the older endpoint was tried by itself), and prices by website.
- An answer above the response limit of the server is an unknown outcome also when the change was made. It takes a product of megabytes.
