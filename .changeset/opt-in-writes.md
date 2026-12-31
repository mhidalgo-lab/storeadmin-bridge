---
"storeadmin-bridge": minor
---

Changes to the store, **off by default**. With `SAB_WRITES=true` and the packs you name, an assistant can propose one change at a time:
order comments, shipments and tracking (`order-writes`), the stock, price or content of one product (`catalog-writes`), coupons
(`promotion-writes`), CMS pages and blocks (`content-writes`). A person sees the exact change and approves it, in the client or on a page of
the team server, and it is sent once. Without that approval nothing is sent. E-mail to customers and what cannot be undone need a
tick of their own. An extension can declare changes too, behind a switch of its own. On Adobe Commerce as a Cloud Service changes are
experimental and need `SAB_WRITES_EXPERIMENTAL`. `doctor` names the permissions that are missing for them. See `docs/guide/writes.md`.
