---
name: storeadmin-workflows
description: How to answer questions about an Adobe Commerce, Magento Open Source or Mage-OS store (products, categories, attributes, orders, invoices, shipments, stock, store views) with the storeadmin MCP tools. Use when the user asks why a product is not shown or cannot be bought, where an order is or why it is stuck, or what is in stock.
---

# Answering questions about a store

| Question | Tool |
|---|---|
| "Why can shoppers not see or buy X?" | `diagnose_product`, with `store_view` |
| "Why is order X stuck?" | `diagnose_order` |
| "Which orders are pending, late or above an amount?" | `search_orders` |
| "What is in order X?" | `get_order` |
| "Was it invoiced, shipped or refunded? Tracking number?" | `list_order_documents` |
| "Which products are disabled, changed or in a category?" | `search_products` |
| "Everything about SKU X" | `get_product` |
| "What does attribute value 7 mean? Is it a filter?" | `get_attribute` |
| "How many can still be sold, and from which source?" | `get_stock` |
| "Which categories are below X?" | `list_categories` with `parent_id` |
| "Which store views, languages and currencies exist?" | `list_stores` |
| "Which version is it? What can it not do? It was upgraded" | `whoami`, with `refresh` after an upgrade |

- Tools whose name starts with a module, such as `mage_os_rma_search_returns`, come from extensions: a store has them only when
  its owner turned them on. `whoami` says which extensions are on, and which would fit the store.
- Call the tool that answers the question directly: `whoami` is not needed first.
- `order_number` is what people see (`000000012`); `order_id` is the internal id.
- Order tools cover all store views unless `store_view` is given. The others read in one store view.
- Dates and times are in UTC. A day as an upper limit includes the whole day.
- To count, read `total` of a search with `limit: 1` instead of paging through it.
- "Late" is a rule of the shop, not a field: search the status with `updated_to` or `created_to`, and say what you used.
