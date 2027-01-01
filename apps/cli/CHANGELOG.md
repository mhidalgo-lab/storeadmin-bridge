# storeadmin-bridge

## 0.11.0

### Minor Changes

- dd4ee95: Disabling a person revokes their tokens and connected apps for good. Before, they worked again once the person was enabled. This also ends those of people who are disabled now, when they are enabled.
- dd4ee95: Security: an open project folder could run its own program with the secrets of your store, because npx runs what the folder it starts
  in brings along. The plugin now leaves that folder first, and `config` prints entries that start the installed program (only Claude Desktop with a team server still uses npx, for `mcp-remote`). **Change the entries
  you have:** run `npm install -g storeadmin-bridge`, then use `storeadmin-bridge` as the command, without npx, or print the entry again
  with `storeadmin-bridge config <client>`. `doctor --clients` finds those that need it.

### Patch Changes

- a434298: The home page of the package on npm is the new documentation site, https://mhidalgo-lab.github.io/storeadmin-bridge/.
- dd4ee95: Findings of the security review before 1.0:
  
  - Requests to the OAuth sign-in and token addresses without an account can no longer use up the daily database writes of Cloudflare
    Free.
  - Remote admin commands do not send the admin token to a proxy in clear text, or with certificate checks off.
  - A person with a limit to some stores no longer learns from a search which of their products are in a category of another website.
  - `generate_coupons` says that the outcome is unknown when the store stops half way, not that nothing changed.
  - With stdio, the record of changes is written to the log at every `SAB_LOG_LEVEL`.
  - The review of an extension shows more: where the message of a failed change comes from, what a change shows first, and when an update
    changes the modules or platforms it is for.
  - `serve` warns when requests seem to come through a proxy that is not in `SAB_TRUSTED_PROXIES`.

## 0.10.0

### Minor Changes

- f037a5b: Links to records in the Admin: set `SAB_STORE_ADMIN_URL` (`store_admin_url` in a file), or on the team server the address of a
  workspace (owner only; `--store-admin-url`, panel, admin API). Off until then. The database gets a migration.
- a5b96b9: Code extensions on the team server and on Cloudflare. `serve` loads them from `SAB_CODE_EXTENSIONS`, and
  `pnpm cf:setup --code-extensions` compiles them into the Worker. A new declaration pauses an extension in a workspace until an
  admin accepts it. Their code is not contained: it has all the rights of the server.
- ac91ff6: Code extensions (ADR-0024): name a TypeScript or JavaScript module in `code_extensions`, or by its full path in `SAB_CODE_EXTENSIONS`, and its tools run in the stdio server. Write it with `storeadmin-bridge/sdk`. A person still approves every change. The code is not sandboxed: it can do everything the server can. `extension check` and `extension test` take a module with `--run-code`.
  
  Control characters from U+0080 to U+009F in an argument that goes into a path, a parameter or a search are refused now, for every tool.
- aa90634: Move the configuration of a team server: `admin config export` writes people, stores, workspaces, grants and manifest
  extensions to a file without any secret, and `admin config import` merges it into another server (owners only, admin API too).
  An import is a dry run until `--apply --plan <digest>`, and what widens access needs `--allow-switches` or
  `--allow-wider-access`.
- d174dd5: Secrets of a store can be kept in the keychain of your system (`keychain store`, then `keychain:<name>` in the
  configuration), bound to the address of the store. `doctor --clients` checks the configuration files of MCP clients,
  `doctor --server <url>` checks a team server, and `doctor` says why a tool is not offered. `config` also knows Windsurf,
  GitHub Copilot CLI and Zed, and prints the form for a team server with `--remote`.
- a0c5a5e: Experimental MCP Tasks, off by default (`SAB_TASKS`), over stdio and `serve`: for a client that asks, reports and the reading
  tools of code extensions answer at once with a task, which it polls or cancels. Tasks and their results are kept in memory
  only. Not on the Worker.
  
  New error codes record why work was stopped: `SAB_CALL_CANCELLED`, `SAB_CALL_STOPPED` and `SAB_ACCESS_ENDED`. A plain
  call whose client goes away on `serve` is now recorded as cancelled, not as a time limit.
- f037a5b: `SAB_CACHE=true` keeps answers that change rarely (websites and store views, categories, attributes, stock sources, group names)
  for up to 10 minutes, per credential, on stdio, `serve` and the Worker. An answer that used it says so. Off by default.
- d2e2d4f: Team server: only an owner can raise, lift or remove a quota, of a workspace or of one person. Admins can still set and lower
  them. Removing someone's access and giving it again keeps their own quotas and what they had used.
- 77442e7: Team server: optional quotas for each person, tool calls and requests to the store a day and a month (`--calls-per-day` and others,
  `admin workspace usage`, `SAB_QUOTA_EXCEEDED`). Optional OpenTelemetry about the server itself (`SAB_OTEL`, off by default), over
  stdio, `serve` and the Worker.
- 1aac804: `config vscode` and the connect page give the configuration that VS Code reads from February 2027 on. A store on this computer with
  `http` is refused at the start when Node would send its credential through a proxy of the environment.

### Patch Changes

- Dependency updates since 0.9.0:
  
  - `smol-toml` 1.9.1: new
- 1aac804: `serve` stops within 10 seconds also when the telemetry collector does not answer. An import says when it lifts somebody out of
  quotas that the workspace may get later, and then needs `--allow-wider-access`.

## 0.9.0

### Minor Changes

- b5d79d1: Extensions can declare changes to the store: `POST` or `PUT` with every key that is sent listed, approved like any other change. They stay
  off until the writes of that extension are allowed (`SAB_WRITE_EXTENSIONS`, `write_extensions`, or an owner in the workspace). The returns
  extension `mage-os-rma` 0.2.0 can add a comment to a return: if you pinned its digest, review it and update the pin.
- b5d79d1: Changes to the store, **off by default**. With `SAB_WRITES=true` and the packs you name, an assistant can propose one change at a time:
  order comments, shipments and tracking (`order-writes`), the stock, price or content of one product (`catalog-writes`), coupons
  (`promotion-writes`), CMS pages and blocks (`content-writes`). A person sees the exact change and approves it, in the client or on a page of
  the team server, and it is sent once. Without that approval nothing is sent. E-mail to customers and what cannot be undone need a
  tick of their own. An extension can declare changes too, behind a switch of its own. On Adobe Commerce as a Cloud Service changes are
  experimental and need `SAB_WRITES_EXPERIMENTAL`. `doctor` names the permissions that are missing for them. See `docs/guide/writes.md`.
- b5d79d1: Team server: changes that a person approves. New switches `SAB_WRITES` and the limits for `serve` and the Worker, owner-only
  switches for workspaces, access and extensions (also `admin` commands), approval pages in the panel, and an extra box when an app
  connects. Everything is off by default. The database gets a migration.

## 0.8.0

### Minor Changes

- af4d83b: The team server connects stores on Adobe Commerce as a Cloud Service too, **experimental** as well: a server-to-server credential for
  shared workspaces, and for personal ones each member signs in with their Adobe ID. The database gets a migration.
  
  On Cloudflare, the logs that Cloudflare writes for each request are now off: they hold whole addresses and headers, and so sign-in codes
  and tokens. Run `pnpm cf:setup` again. If you set `observability` yourself, change it as the guide says.
- 1a96a9b: Adobe Commerce as a Cloud Service, **experimental**: built from Adobe's documentation and not checked on a real tenant yet. Set the
  address of the tenant and an OAuth Server-to-Server credential with `SAB_IMS_CLIENT_ID`, `SAB_IMS_CLIENT_SECRET` and
  `SAB_IMS_ORG_ID`, or `ims` in the file. All packs work there except `content`, which Adobe does not offer over REST. An extension says
  with `platforms` where it works; without it, only on self-managed stores. The address now decides the platform: `SAB_PLATFORM=saas`
  with another address stops the start. Extensions may no longer read
  `/V1/oauth2ac`, `/V1/system/config`, `/V1/webhooks`, `/V1/eventing` and `/V1/oope_...`, which can hold keys.

## 0.7.1

### Patch Changes

- 71518e0: `search_products`, `search_orders` and `list_categories` no longer repeat or lose rows between pages when several have the same time or
  position, as after an import.
- 922c1f0: The page on npm names the optional packs and the team server.

## 0.7.0

### Minor Changes

- a91c549: Seven more packs, all off until you name them: `inventory`, `promotions`, `content`, `customers`, `b2b`, `returns` and
  `reports`, with 20 tools. Reports find orders at risk, gaps in the catalogue, price rules that conflict and differences
  between store views. `whoami` and `doctor` say which packs your store could use. Clients that support prompts and resources
  get both. The names of the packs are now reserved: an extension of your own with one of them needs another id.
- a91c549: Prompts to start from: investigate an order, why a product is not visible, daily check, and reviews of promotions, catalogue and low
  stock. A client shows the ones that your tools can answer. Three short texts can be added to a conversation: states of an order, stock
  figures, and websites, stores and store views.

## 0.6.0

### Minor Changes

- 2b5bf83: claude.ai, the Claude apps and IDEs can connect to a team server with OAuth 2.1: paste the address, sign in, approve. The page shows
  who asks and the packs and extensions they get; customer data is a separate box. Off until `SAB_OAUTH=true`. Owners see and disable
  apps in the panel and with `admin app`.

## 0.5.0

### Minor Changes

- bdc99b0: The team server has a web panel: people sign in with Google, GitHub, Cloudflare Access or an OpenID Connect provider, and owners and admins manage the server in the browser. The panel has the extension library, where everything an extension adds can be read before it is installed. A workspace can ask each person for their own store login (`admin workspace add --personal`), and a password or one-time code is never kept.

### Patch Changes

- Dependency updates since 0.4.0:
  
  - `jose` 6.3.1: new

## 0.4.0

### Minor Changes

- 5313966: Team server: `admin key status` shows how far the move to a new master key is: the versions, what is left, and the credentials that could not be rewrapped (their ids and names, never their values). The admin API has the same at `GET /admin/api/v1/key-rotation`, for admins and owners.
- b7c1041: Team server: a store password that was refused is remembered in the database, so that no restart and no other process sends it again and locks the admin user. Requests that arrive together send it once. Enter the credential again after correcting it, or test it (`admin credential test`) once the store accepts it. The shared limits of a store need two database calls for each request instead of about ten.

## 0.3.0

### Minor Changes

- 56783bf: People can be limited to some websites or store views, on the team server. Every built-in tool and extension keeps to the limit, and each row is checked.
- 7f1afa6: Add `storeadmin-bridge admin`: manage the users, stores, credentials, workspaces, extensions, grants and tokens of a
  team server, on its database or through its admin API.
- 7f1afa6: New command `storeadmin-bridge serve`: one server for a team over HTTP, with the credentials of the stores in one place and a personal token for each person. Settings are the `SAB_*` names of ADR-0016.

### Patch Changes

- Dependency updates since 0.2.0:
  
  - `hono` 4.13.28: new
- 56783bf: A value of `.` or `..`, such as an SKU, is refused. It made the store answer for another address than the one of the tool.

## 0.2.0

### Minor Changes

- e1e2a6d: Extensions: tools for the modules of your store, described in a YAML file. Turn them on with `SAB_EXTENSIONS`, or per
  connection in the configuration file. Three come with the package, off by default: `cronjob-manager`, `magefan-blog` and
  `mage-os-rma`. `whoami` and `doctor` say which ones your store could use, and `extension check` shows what one reads and says
  before you turn it on. To write one: `extension init --from-store` drafts it from the schema of a store, and `extension test`
  runs it against invented answers.
  
  Also fixed: a cursor or an argument made by hand could end in an internal error, and clients were not told when only the
  modules of a store had changed.

## 0.1.0

### Minor Changes

- e1e10cd: Connections to stores: an integration or an admin user, set in environment variables or a file, and a `login` command for two-factor sign-in.
- 4c57f1a: `storeadmin-bridge doctor` checks each connection and permission and says what to fix, and `storeadmin-bridge config <client>` prints what to add to an MCP client. There is also a Claude Code plugin.
- 4c57f1a: Tools that read a store: store views, products, categories, attributes, orders with their documents, and stock, and two that explain why a product cannot be bought or an order does not move. The server finds out by itself which of them each store can run, and looks again after an upgrade.

## 0.0.0

Development version, never released: the server shell with one tool, `whoami`.
