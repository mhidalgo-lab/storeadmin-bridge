# storeadmin-bridge

An MCP server that lets AI assistants read an Adobe Commerce, Magento Open Source or Mage-OS store: ask why a product is not
visible, where an order is stuck, or which promotions conflict, and get the answer from the store itself.

> **Unofficial.** Not affiliated with, endorsed by or supported by Adobe. Adobe, Adobe Commerce and Magento are trademarks
> of Adobe Inc.

- **Read-only until you say otherwise.** Changes are off by default. Where you allow them, a person sees and approves
  [each single one](docs/guide/writes.md) before it is sent.
- **On your computer or for a team.** Run it next to your MCP client, or host one server with sign-in, a panel and limits for each person.
- **Knows your store.** It finds out what the store offers and shows only the tools that work there.
- **Your modules too.** A short YAML file turns the endpoints of a custom module into tools.
- **Careful with data.** Personal data of customers is hidden unless you allow it, and text from the store is marked as
  untrusted for the assistant.

**Status: 0.x.** Settings and tool names can still change between minor versions. Support for
[Adobe Commerce as a Cloud Service](docs/guide/cloud-service.md) is experimental: it was built from Adobe's documentation and not checked
on a real tenant.

## Quick start

You need Node 24 or later, and an integration in the store with the
[permissions you want to give](docs/guide/getting-started.md#1-create-an-integration-in-the-store).

```sh
npm install -g storeadmin-bridge
storeadmin-bridge config claude-code
```

prints the command for Claude Code, with placeholders for your store. Other clients: `claude-desktop`, `cursor`, `vscode`,
`windsurf`, `codex`, `copilot-cli`, `gemini-cli`, `zed`. Then, with the same settings in the environment, check the connection and every permission:

```sh
storeadmin-bridge doctor
```

The [getting started guide](docs/guide/getting-started.md) goes through it step by step.

## What you can ask

| Ask | Pack | On by default |
|---|---|---|
| Which stores, websites and store views are there? | `core` | always |
| Find products, categories and attributes | `catalog` | yes |
| Find orders, their invoices, shipments and refunds | `orders` | yes |
| How many can be sold, and from where? | `stock` | yes |
| Why can nobody buy this product? What is this order waiting for? | `diagnostics` | yes |
| Which orders are late? What is missing in the catalogue? Which promotions conflict? What differs between store views? | `reports` | no |
| Price rules and coupons | `promotions` | no |
| Inventory sources, and what runs low in each | `inventory` | no |
| CMS pages and blocks | `content` | no |
| Customers and their groups | `customers` | no |
| Companies, shared catalogs and quotes (Adobe Commerce) | `b2b` | no |
| Returns (Adobe Commerce) | `returns` | no |

Turn packs on with [`SAB_PACKS`](docs/reference/configuration.md#packs). Your assistant can call `whoami` to see which ones your store
could use. Clients that show prompts also get starting points, such as a daily check.

**Changes**, off until you set `SAB_WRITES` and name the pack: order comments, shipments and tracking (`order-writes`), one
product's stock, price or content (`catalog-writes`), coupons (`promotion-writes`), CMS pages and blocks (`content-writes`).
[How approval works](docs/guide/writes.md).

**Modules.** Extensions for Mage-OS RMA, Magefan Blog and Cron Job Manager come with the package, off by default.
[Write your own](docs/guide/extensions.md), starting from a draft made from your store. What takes several calls
or some logic can be a [code extension](docs/guide/code-extensions.md) in TypeScript.

## For a team

One server holds the store credentials, and each person gets their own access: which packs and extensions, which websites
or store views, whether customer data is shown, and how many calls a day. Every call is in an audit log.

- [Self-hosting](docs/guide/self-hosting.md) with Node or Docker
- [On Cloudflare](docs/guide/cloudflare.md): the same server on a Worker with D1
- [The panel](docs/guide/admin-panel.md): sign in and manage it in the browser
- [Moving a server](docs/guide/moving-a-server.md): the configuration as a file, without secrets
- [Observability](docs/guide/observability.md): telemetry to your own collector, off by default
- [Apps with OAuth](docs/guide/connect-apps.md): claude.ai, mobile and IDE clients, without a token to paste
- [Threat model](docs/THREAT-MODEL.md): what it protects, and what not

## More

- [Documentation site](https://mhidalgo-lab.github.io/storeadmin-bridge/): these documents with search, and a page for each
  tool and command
- [Configuration](docs/reference/configuration.md): every setting, pack and tool
- [Changes with approval](docs/guide/writes.md)
- [Adobe Commerce as a Cloud Service](docs/guide/cloud-service.md), experimental
- [Support, versions and deprecation](docs/reference/support.md): what stays the same from 1.0, also for your extensions
- [Roadmap](docs/ROADMAP.md) and [releases](https://github.com/mhidalgo-lab/storeadmin-bridge/releases)
- [Contributing](CONTRIBUTING.md), [security policy](SECURITY.md), [rules for changes](AGENTS.md)
- [Decisions](docs/adr) and [research](docs/RESEARCH.md): why it is built like this, and how the platform behaves

Apache-2.0, see [LICENSE](LICENSE).
