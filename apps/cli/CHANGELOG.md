# storeadmin-bridge

## 0.1.0

### Minor Changes

- e1e10cd: Connections to stores: an integration or an admin user, set in environment variables or a file, and a `login` command for two-factor sign-in.
- 4c57f1a: `storeadmin-bridge doctor` checks each connection and permission and says what to fix, and `storeadmin-bridge config <client>` prints what to add to an MCP client. There is also a Claude Code plugin.
- 4c57f1a: Tools that read a store: store views, products, categories, attributes, orders with their documents, and stock, and two that explain why a product cannot be bought or an order does not move. The server finds out by itself which of them each store can run, and looks again after an upgrade.

## 0.0.0

Development version, never released: the server shell with one tool, `whoami`.
