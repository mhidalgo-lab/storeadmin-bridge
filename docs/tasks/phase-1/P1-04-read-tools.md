---
id: P1-04
title: Read tools of the default packs
status: done
priority: high
depends: [P1-03]
adr: [0004]
---

| Pack | Tools |
|---|---|
| `core` | `whoami`, `list_stores` |
| `catalog` | `search_products`, `get_product`, `list_categories`, `get_attribute` |
| `orders` | `search_orders`, `get_order`, `list_order_documents` (invoices, shipments, credit memos) |
| `stock` | `get_stock` (says when multi-source inventory makes the legacy figure misleading) |
| `diagnostics` | `diagnose_product` (why it is not shown or not salable), `diagnose_order` (what it is waiting for) |

## Acceptance

- [x] Every tool has behaviour tests, a hostile-data test and routing eval cases
- [x] Every answer names the store view it was read in
- [x] Customer data hidden by default in orders
- [x] Diagnoses report each check as pass, attention, fail or unknown
