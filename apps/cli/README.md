# storeadmin-bridge

An MCP server that lets AI assistants read an Adobe Commerce or Magento Open Source store over its REST and GraphQL APIs:
products, categories, attributes, orders and their documents, and stock. It also explains why a product cannot be bought or
an order does not move. Read-only by default: changes can be switched on, and a person approves each one.

More packs can be turned on with `SAB_PACKS`: reports (orders at risk, gaps in the catalogue, promotions that conflict, differences
between store views), promotions, inventory sources, CMS content, customers, B2B and returns.

For a team, `storeadmin-bridge serve` runs one server with sign-in, a panel, limits for each person and an audit log:
see [self-hosting](https://github.com/mhidalgo-lab/storeadmin-bridge/blob/main/docs/guide/self-hosting.md).

> **Unofficial.** Not affiliated with, endorsed by or supported by Adobe. Adobe, Adobe Commerce and Magento are trademarks
> of Adobe Inc.

```sh
npx --prefix / -y storeadmin-bridge config claude-code
```

prints what to add to your MCP client, with placeholders. Other clients: `claude-desktop`, `cursor`, `vscode`,
`windsurf`, `codex`, `copilot-cli`, `gemini-cli`, `zed`. Connect with an integration or an admin user; `npx --prefix / -y storeadmin-bridge doctor` checks the connection and
every permission and says what to fix.

The server finds out which Magento version a store runs and which tools it can offer there, and looks again after an upgrade.

Modules of your store get tools too, from a small YAML file. Those for Mage-OS RMA, Magefan Blog and Cron Job Manager are
included, off by default: see [extensions](https://github.com/mhidalgo-lab/storeadmin-bridge/blob/main/docs/guide/extensions.md).
What takes several calls or some logic can be a
[code extension](https://github.com/mhidalgo-lab/storeadmin-bridge/blob/main/docs/guide/code-extensions.md) in TypeScript.

Start here: [getting started](https://github.com/mhidalgo-lab/storeadmin-bridge/blob/main/docs/guide/getting-started.md).
Tools, configuration and source: https://github.com/mhidalgo-lab/storeadmin-bridge
