# Getting started

Unofficial and not affiliated with Adobe. The server only reads.

## 1. Create an integration in the store

In the admin: **System > Extensions > Integrations > Add New Integration**.

1. Give it a name, such as "AI assistant (read)". No addresses are needed.
2. Under **API**, choose **Custom** and tick only what you want to use:

| Permission | Pack | Tools that need it |
|---|---|---|
| Stores > Settings > All Stores | `core` | `list_stores`, every tool with store_view |
| Catalog > Inventory > Products | `catalog` | `search_products`, `get_product`, `diagnose_product` |
| Catalog > Inventory > Categories | `catalog` | `list_categories` |
| Stores > Attributes > Product | `catalog` | `get_attribute` |
| Sales > Operations > Orders > Actions > View | `orders` | `search_orders`, `get_order`, `list_order_documents`, `diagnose_order` |
| Sales > Operations > Invoices | `orders` | `list_order_documents` |
| Sales > Operations > Shipments | `orders` | `list_order_documents` |
| Sales > Operations > Credit Memos | `orders` | `list_order_documents` |
| Catalog > Inventory | `stock` | `get_stock`, `diagnose_product` |
| Stores > Inventory > Sources | `stock` | `get_stock` |
| Stores > Inventory > Stocks | `stock` | `get_stock` |
| Stores > Inventory > Sales Stock | `stock` | `get_stock` |

   The three under Stores > Inventory only exist on stores that use inventory sources. Ticking a parent also ticks what
   is below it: untick what is not in the table. Some of these also allow changes in the store. This server never makes
   any, but keep the credential as safe as an admin password.
3. Save, then **Activate** and **Allow**. The store shows four values: consumer key, consumer secret, access token and
   access token secret.

Without the rights to create an integration, or on a local store, use an [admin user](../reference/configuration.md).

## 2. Add the server to your MCP client

```sh
npx -y storeadmin-bridge config claude-code
```

prints what to add, with placeholders. Other clients: `claude-desktop`, `cursor`, `vscode`, `codex`, `gemini-cli`. For
several stores, use a [file](../reference/configuration.md#several-stores).

## 3. Check it

With the same settings in the environment:

```sh
npx -y storeadmin-bridge doctor
```

It tries every permission above and says what to fix. The usual causes:

| It says | What to do |
|---|---|
| Stores refuse integration tokens as bearer tokens by default | Use the four values, not only the access token |
| no permission | Tick it in the integration, save, and authorise it again |
| A web page came instead of an answer, or the request was blocked | Let this server through the firewall or bot protection |
| The website asks for its own password | Exempt `/rest` and `/graphql` from it: it uses the same header as the store sign-in |
| No store view with this code | Use the code, not the name: `list_stores` shows them |
| The store does not list its endpoints | Nothing to do. A module describes its API wrongly; its developer can find it by opening `/rest/all/schema?services=all` |

## 4. Ask

- "Why can shoppers not see SKU MUG-1 in the French store?"
- "Which orders have been processing for more than a week?"
- "How many of MUG-1 can still be sold?"

## 5. Add the modules of your store

Returns, cron runs, a blog, or your own module: see [extensions](extensions.md). `doctor` names the ones that fit your store.
