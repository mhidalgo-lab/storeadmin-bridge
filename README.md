# storeadmin-bridge

Unofficial MCP server for Adobe Commerce and Magento Open Source, over their REST and GraphQL APIs. Not affiliated
with Adobe.

**Status: 0.x.** It only reads. Settings and tool names can still change between minor versions.

- [Getting started](docs/guide/getting-started.md): the integration, its permissions, and your MCP client
- [Extensions](docs/guide/extensions.md): tools for the modules of your store, from a YAML file
- [Self-hosting](docs/guide/self-hosting.md): one server for a team, with a key and limits for each person
- [On Cloudflare](docs/guide/cloudflare.md): the same server on a Worker with D1
- [The panel](docs/guide/admin-panel.md): sign in, manage the server and connect clients in the browser
- [Apps with OAuth](docs/guide/connect-apps.md): claude.ai, mobile and IDE clients, without a token to paste
- [Threat model](docs/THREAT-MODEL.md): what the team server protects, and what not
- [Roadmap](docs/ROADMAP.md): phases and tasks
- [Research](docs/RESEARCH.md): similar projects and API facts
- [ADR-0003](docs/adr/0003-extensions.md): extensions, and turning them on per project
- [Contributing](CONTRIBUTING.md), [security policy](SECURITY.md), [rules for changes](AGENTS.md)

Twelve read-only tools to begin with: stores, products, categories, attributes, orders and their documents, stock, and two that explain
why a product cannot be bought or an order does not move. Twenty more are in packs that you turn on: promotions, reports, inventory sources, CMS content, customers,
B2B and returns. Clients that show prompts get starting points too, such as a daily check. See
[configuration](docs/reference/configuration.md).
