---
name: storeadmin-workflows
description: How to answer questions about an Adobe Commerce, Magento Open Source or Mage-OS store (products, categories, attributes, orders, invoices, shipments, stock, store views, promotions, CMS content, customers, companies, returns) with the storeadmin MCP tools. Use when the user asks why a product is not shown or cannot be bought, where an order is or why it is stuck, or what is in stock.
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

Only when the owner turned their pack on (`whoami` says which packs are off):

| Question | Tool |
|---|---|
| "Which orders are late or stuck?" | `report_orders_at_risk` |
| "Which products miss an image, text, weight or price?" | `report_catalog_quality` |
| "Do our promotions conflict?" | `report_promotion_conflicts` |
| "What differs between store views? Is a translation missing?" | `compare_store_views` |
| "What does this promotion do? Which are active?" | `get_price_rule`, `search_price_rules` |
| "Is this coupon valid, and how often was it used?" | `search_coupons` |
| "What is running low, and in which source?" | `list_low_stock`, `list_sources` |
| "Find or read a CMS page or block" | `search_content`, `get_content` |
| "Who is this customer? Which groups exist?" | `search_customers`, `get_customer`, `list_customer_groups` |
| "Companies, credit, shared catalogs, quotes" | `search_companies`, `get_company`, `list_shared_catalogs`, `search_quotes` |
| "Which returns are open? What is in return X?" | `search_returns`, `get_return` |

Only when the owner allowed changes and turned the pack on. Each one proposes, and a person approves:

| Request | Tool |
|---|---|
| "Add a note to order X" | `add_order_comment` |
| "Ship order X", "add this tracking number" | `create_shipment`, `add_shipment_tracking` |
| "Set the stock, price, name or status of SKU X" | `update_stock`, `update_price`, `update_product` |
| "Make a coupon, or fifty, for this rule" | `create_coupon`, `generate_coupons` |
| "Correct this text on a CMS page or block" | `update_content` |

- Tools whose name starts with a module, such as `mage_os_rma_search_returns`, come from extensions: a store has them only when
  its owner turned them on. `whoami` says which extensions are on, and which would fit the store.
- Call the tool that answers the question directly: `whoami` is not needed first.
- `order_number` is what people see (`000000012`); `order_id` is the internal id.
- Order tools cover all store views unless `store_view` is given. The others read in one store view.
- Dates and times are in UTC. A day as an upper limit includes the whole day.
- To count, read `total` of a search with `limit: 1` instead of paging through it.
- "Late" is a rule of the shop, not a field: search the status with `updated_to` or `created_to`, and say what you used.
