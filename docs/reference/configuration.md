# Configuration

Settings are environment variables, for one store, or a file, for several. A name the server does not know stops the
start, so a typing mistake is never ignored.

## One store

| Variable | Meaning |
|---|---|
| `SAB_URL` | Address of the storefront, such as `https://store.example.com`. `http://` only for a store on this computer; where Node is told to use a proxy, name its host in `NO_PROXY` too |
| `SAB_CONSUMER_KEY`, `SAB_CONSUMER_SECRET`, `SAB_ACCESS_TOKEN`, `SAB_ACCESS_TOKEN_SECRET` | An integration (recommended). In the store's admin: System > Extensions > Integrations |
| `SAB_BEARER_TOKEN` | An integration token used alone. Stores refuse this by default |
| `SAB_ADMIN_USERNAME`, `SAB_ADMIN_PASSWORD` | An admin user. The password may be left out: `login` then asks for it |
| `SAB_IMS_CLIENT_ID`, `SAB_IMS_CLIENT_SECRET`, `SAB_IMS_ORG_ID` | An Adobe OAuth Server-to-Server credential, for [Adobe Commerce as a Cloud Service](../guide/cloud-service.md) only. Experimental |
| `SAB_STORE_VIEW` | Code of the store view to use when a question names none |
| `SAB_PACKS` | Packs to turn on, separated by commas. Default: the [first table below](#packs). A list replaces it, so name those too |
| `SAB_EXTENSIONS` | Extensions to turn on, separated by commas: ids of those that come with the package, or full paths of files. A path with a comma needs `SAB_CONFIG`. See [Extensions](#extensions) |
| `SAB_CODE_EXTENSIONS` | [Code extensions](../guide/code-extensions.md) to load: **full paths** of files, separated by commas. Relative paths and package names go in `code_extensions` of `SAB_CONFIG`, which must then be a full path. **Their code runs with all the rights of the server.** Then turned on as the others are; a single store has all of them |
| `SAB_STORE_ADMIN_URL` | Address of the Admin with its front name, such as `https://store.example.com/admin`. Answers then [link to records there](#links-to-the-admin). Default: no links |
| `SAB_CUSTOMER_DATA` | `true` shows personal data of customers. Default `false` |
| `SAB_PLATFORM` | Not needed: the address says it. `self-managed` or `saas`; a value that does not fit the address stops the start |
| `SAB_WRITES` | `true` offers the tools that [change something](#changes), from the packs you name. A person approves each change. Default `false` |
| `SAB_WRITES_EXPERIMENTAL` | `true` also allows them on Adobe Commerce as a Cloud Service, where they were never checked |
| `SAB_WRITE_EXTENSIONS` | Ids of the extensions that may change something, separated by commas |
| `SAB_WRITE_LIMIT` | Approved changes a day, 1 to 1000. Default 20 |
| `SAB_WRITE_PRICE_CHANGE_PCT` | A price change above this percentage needs a box of its own, 1 to 50. Default 20 |

Use one kind of credential. `storeadmin-bridge doctor` checks it, and the [guide](../guide/getting-started.md) lists the
permissions to give.

## Secrets in the keychain of your system

On your own computer a secret does not have to be in the configuration. Store the secrets of one store once:

```sh
storeadmin-bridge keychain store shop --url https://store.example.com
```

It asks for the four values of an integration without showing them (`--kind bearer`, `admin --username <user>` or
`ims --client-id <id>` for the other sign-ins). Then write `keychain:shop` where a secret goes: in the four `SAB_*` settings
of an integration (each takes its own value), in `SAB_BEARER_TOKEN`, `SAB_ADMIN_PASSWORD` or `SAB_IMS_CLIENT_SECRET`, or
in the same keys of a `SAB_CONFIG` file. The item is used only for the address, kind and user it was stored for, and not
while `NODE_TLS_REJECT_UNAUTHORIZED=0`. Who can edit the command or the environment of the server can still get at it.

`keychain check shop` says what it was stored for and `keychain delete shop` removes it. macOS, Windows and Linux with a
Secret Service (`secret-tool`; servers, containers and WSL usually have none). The team server and the Worker refuse a
reference (ADR-0027).

## Packs

| Pack | Tools |
|---|---|
| `core` (always on) | `whoami`, `list_stores` |
| `catalog` | `search_products`, `get_product`, `list_categories`, `get_attribute` |
| `orders` | `search_orders`, `get_order`, `list_order_documents` |
| `stock` | `get_stock` |
| `diagnostics` | `diagnose_product`, `diagnose_order` |

These are off until you name them, because each one makes the tool list longer and needs its own permissions. `whoami` and
`doctor` say which ones your store could use:

| Pack | Tools |
|---|---|
| `inventory` | `list_sources`, `list_low_stock` |
| `promotions` | `search_price_rules`, `get_price_rule`, `search_coupons`. Shows coupon codes, which work like money |
| `content` | `search_content`, `get_content`: CMS pages and blocks. Not on Adobe Commerce as a Cloud Service |
| `customers` | `search_customers`, `get_customer`, `list_customer_groups`. Names, e-mail and addresses only with `SAB_CUSTOMER_DATA` |
| `b2b` | `search_companies`, `get_company`, `list_shared_catalogs`, `search_quotes`. Adobe Commerce with B2B |
| `returns` | `search_returns`, `get_return`. Adobe Commerce; for Mage-OS use the extension `mage-os-rma` |
| `reports` | `report_catalog_quality`, `report_orders_at_risk`, `report_promotion_conflicts`, `compare_store_views` |

For example `SAB_PACKS=catalog,orders,stock,diagnostics,reports,promotions`.

## Changes

Off by default. With `SAB_WRITES=true` (in the file: `writes: true` on a connection) these packs may be named too:

| Pack | Tools |
|---|---|
| `order-writes` | `add_order_comment`, `create_shipment`, `add_shipment_tracking` |
| `catalog-writes` | `update_stock`, `update_price`, `update_product` (status, name, texts) |
| `promotion-writes` | `create_coupon`, `generate_coupons` |
| `content-writes` | `update_content` (CMS pages and blocks) |

Each call changes one record, and nothing is sent until you approve that exact change in your client. A client that cannot
ask cannot change anything. `storeadmin-bridge doctor` names the permissions for changes that are missing. What can be changed, how approval looks and the permissions:
[changes to the store](../guide/writes.md). In the file,
`writes_experimental` and `write_extensions` stand for the variables of the same name; the two limits are variables only.

Clients that show prompts offer the ones your tools can answer: investigate an order, why a product is not visible, daily check, and
reviews of promotions, catalogue and low stock. Three texts explain order states, stock figures and scopes. There is nothing to set.

A tool is offered when its pack is on and the store has what it needs. The server looks at each store on first use, once
a day, and when `whoami` is called with `refresh`: after an upgrade nothing has to be configured.

## Extensions

An extension adds tools for a module of your store. It is a YAML file, never code. [How to write one](../guide/extensions.md).

These come with the package and are off until you name them:

| Id | For |
|---|---|
| `cronjob-manager` | Cron Job Manager by Ethan Yehuda: cron runs and jobs |
| `magefan-blog` | Magefan Blog: posts and categories |
| `mage-os-rma` | Mage-OS RMA: returns, their items and comments |

`whoami` and `doctor` name the ones whose module a store has. For another module, give the path of your own file.

**Review an extension before you turn it on.** The model trusts its descriptions, and it decides what is read:

```sh
storeadmin-bridge extension check ./acme.yaml            # what it reads, shows and says, and its digest
storeadmin-bridge extension check ./acme.yaml staging    # the same, and tries it on a store
```

To load only the version you reviewed, add its digest: `./acme.yaml#sha256:...`. If the file changes, the server does not
start. Without a digest, whatever is in the file is loaded.

An extension that cannot be used stops the start. So does a tool list of more than 60,000 characters, because clients send
it to the model on every turn.

## Several stores

`SAB_CONFIG` is the path of a YAML file. Secrets are never written in it, only the names of environment variables:

```yaml
default: staging
extensions: [mage-os-rma, ./acme.yaml]     # read, but on nowhere yet; paths start at this file
code_extensions: [./acme-stock.ts]         # modules of code, which run with the rights of the server
connections:
  staging:
    url: https://staging.example.com
    integration:
      consumer_key: ${STAGING_CONSUMER_KEY}
      consumer_secret: ${STAGING_CONSUMER_SECRET}
      access_token: ${STAGING_ACCESS_TOKEN}
      access_token_secret: ${STAGING_ACCESS_TOKEN_SECRET}
    packs: [catalog, orders]
    extensions: [mage-os-rma, acme-warranty]  # ids, of code extensions too; without this line, none
  local:
    url: http://localhost:8480
    admin: { username: jane, password: "${LOCAL_ADMIN_PASSWORD}" }
    store_view: default
    customer_data: true
  cloud:                                   # Adobe Commerce as a Cloud Service, experimental
    url: https://na1.api.commerce.adobe.com/<tenant id>
    ims:
      client_id: <client id>
      client_secret: ${CLOUD_CLIENT_SECRET}
      org_id: <organization id>@AdobeOrg
```

Other keys: `store_admin_url` (see [Links to the Admin](#links-to-the-admin)), `platform`, and `bearer_token` under `integration`. Without `default`, and with several stores, a call must
name one.

## For the whole server

| Variable | Meaning | Default |
|---|---|---|
| `SAB_CALL_BUDGET` | Most requests to a store in one tool call, 1 to 100 | 20 |
| `SAB_CONCURRENCY` | Most requests to a store at the same time, 1 to 25. | 3 |
| `SAB_LOG_LEVEL` | `debug`, `info`, `warn` or `error`. With stdio the record of changes is always written | `info` |
| `SAB_CACHE` | `true` keeps answers that [change rarely](#query-cache) for a few minutes | `false` |
| `SAB_TASKS` | `true` offers [MCP Tasks](#mcp-tasks-experimental) (experimental) | `false` |
| `SAB_STATE_DIR` | Folder for logins made by hand, and for what is known about each store | `~/.local/state/storeadmin-bridge`, or `%LOCALAPPDATA%` on Windows |

## Telemetry

For stdio, `serve` and the Worker. Off by default. What is sent and how: [observability](../guide/observability.md).

| Variable | Meaning | Default |
|---|---|---|
| `SAB_OTEL` | `true` sends traces, metrics and logs about the server to your collector | `false` |
| `SAB_OTEL_ENDPOINT` | Base address of its OTLP/HTTP receiver. `https`, or `http` to this computer. Required when on | |
| `SAB_OTEL_HEADERS` | `name=value` pairs, separated by commas. A secret | none |
| `SAB_OTEL_SIGNALS` | Of `traces,metrics,logs` | all three |
| `SAB_OTEL_TIMEOUT_MS` | Time limit of one export, 100 to 10000 | 5000 |
| `SAB_OTEL_INTERVAL_MS` | How often stdio and `serve` send, 1000 to 300000. Not on the Worker | 10000 |
| `SAB_OTEL_SERVICE_NAME` | `service.name` | `storeadmin-bridge` |

## Query cache

With `SAB_CACHE=true` the server keeps what describes the shape of the store for 5 minutes (websites, stores, store views and
their configuration, categories, attributes, stock sources and stocks) or 10 (names of customer groups and of return
attributes). Orders, customers, products, prices, stock, coupons, content and everything of extensions are always asked anew, as
is all that a change is planned and checked with. An answer that used kept data says so, with its age. A change made in the
store shows after up to that time ([ADR-0025](../adr/0025-query-cache.md)).

## MCP Tasks (experimental)

With `SAB_TASKS=true`, over stdio and `serve`, a client that declares the extension `io.modelcontextprotocol/tasks` on a
call of `compare_store_views`, `report_catalog_quality`, `report_orders_at_risk`, `report_promotion_conflicts` or a reading
tool of a code extension gets a task at once, and polls `tasks/get` or calls `tasks/cancel`. Other clients and other tools
are answered as before, and no change to the store ever runs as a task.

A task and its result are kept in the memory of the process, for 15 minutes at most: they are gone after a restart, and
with several `serve` processes only the one that runs a task knows it. When there are too many, the oldest finished one
is dropped earlier. At most 3 tasks of a person, 6 of a workspace and 8 of a process run at once, each for up to 5
minutes. Past that, a call is answered in the request as without tasks.

Work that was stopped is recorded as `SAB_CALL_CANCELLED` (cancelled, or the client went away, plain calls on `serve`
included), `SAB_CALL_STOPPED` (the server stopped it) or `SAB_ACCESS_ENDED`. The other limits and who can see a task: [ADR-0030](../adr/0030-mcp-tasks.md). The Worker
does not offer tasks and refuses the setting. The API of the SDK behind this is experimental and may change.

## Links to the Admin

The address ends at the front name of the Admin: do not copy the page and key that a browser shows after it.

With the address of the Admin set, answers about one order, product, customer, page, block, price rule, company, return,
attribute or order document link to its page there. On a team server it is a field of the workspace that only an owner sets, in
the panel or with `admin workspace update <slug> --store-admin-url <address>` (`--clear-store-admin-url` removes it).

Stores add a secret key to Admin addresses by default ("Add Secret Key to URLs"). The server cannot know it, so most links then
open the dashboard once you are signed in: only order, product and company pages open. Leave the setting on unless your security people
decide otherwise. Without it, a page on another site can send your signed-in browser to an Admin address that acts in your name.

## The team server

`storeadmin-bridge serve` takes other settings: stores and credentials are added with its admin commands, never here. A
setting of the lists above stops its start, except `SAB_CALL_BUDGET`, `SAB_CONCURRENCY`, `SAB_LOG_LEVEL`, `SAB_CACHE`,
`SAB_TASKS`, those of telemetry, and those that the table below names again. How to run it:
[self-hosting](../guide/self-hosting.md).

| Variable | Meaning | Default |
|---|---|---|
| `SAB_DATABASE` | Path of the database file. Required | |
| `SAB_MASTER_KEY` | Key that seals the credentials: `v1:` and 32 random bytes. Required | |
| `SAB_MASTER_KEY_PREVIOUS` | The old key while you change it | |
| `SAB_PUBLIC_URL` | Address people use, without a path. Requests for any other name are refused. Required | |
| `SAB_LISTEN` | Address and port to listen on | `127.0.0.1:8787` |
| `SAB_TRUSTED_PROXIES` | Addresses or ranges of your reverse proxies, separated by commas. Only these may say who the client is | none |
| `SAB_ALLOWED_STORE_DOMAINS` | Stores may only be under these domains, separated by commas | any |
| `SAB_ALLOW_PRIVATE_ADDRESSES` | `true` allows stores with a private address, such as staging in your network | `false` |
| `SAB_AUDIT_RETENTION_DAYS` | Days the audit log is kept | 90 |
| `SAB_TEST_MODE` | `true` allows stores on this computer, with `http`. Only for trying it out | `false` |
| `SAB_CODE_EXTENSIONS` | [Code extensions](../guide/code-extensions.md#on-a-team-server) of this deployment: **full paths** of files, separated by commas. Loaded once, at the start. **Their code runs with all the rights of the server** | none |
| `SAB_WRITES` | `true` lets workspaces and people be allowed [changes to the store](../guide/self-hosting.md#changes-to-the-store) | `false` |
| `SAB_WRITES_EXPERIMENTAL` | `true` also for stores on the Cloud Service, unverified. Needs `SAB_WRITES` | `false` |
| `SAB_WRITE_LIMIT` | Approved changes a day for one access | 20 |
| `SAB_WRITE_LIMIT_SERVER` | Approved changes a day for the whole server | 200 |
| `SAB_WRITE_PRICE_CHANGE_PCT` | A price that changes by more than this needs its own box, 1 to 50 | 20 |

`SAB_CONCURRENCY` then counts for each credential, for everybody together; one person can hold all but one of them.

## Configuration files

Owners move the configuration of a team server as a file ([guide](../guide/moving-a-server.md), ADR-0031).

| Command | Admin API | What it does |
|---|---|---|
| `admin config export --out <file> [--force]` | `POST /config/export` with `{}` | Writes the file, without secrets |
| `admin config import --in <file> [--update]` | `POST /config/import` with `{file, update}` | Shows the plan, changes nothing |
| `... --apply --plan <digest> [--allow-switches] [--allow-wider-access]` | the same with `apply`, `plan`, `allowSwitches`, `allowWiderAccess` | Applies that plan |

`file` is the text of the file. The format is `storeadmin-bridge-config`, version 1, at most 768 KiB.

A server can export and import with at most 1000 people (erased ones do not count), 100 stores, 500 credentials, 200
workspaces, 2000 grants and 100 extension versions that workspaces run.

## Sign-in with identity providers

For `serve` and the Worker. Without a provider there is no panel and everything else works as before. Client secrets come
from the environment (`serve`) or are secrets of the Worker, never `vars`. A provider that is half set stops the start.
The redirect address to register with Google, GitHub or your OpenID Connect provider is
`<SAB_PUBLIC_URL>/auth/callback/<google, github or oidc>`.

Every enabled provider is trusted for every verified email address: enable only providers that check who owns it.

| Variable | Meaning | Default |
|---|---|---|
| `SAB_GOOGLE_CLIENT_ID`, `SAB_GOOGLE_CLIENT_SECRET` | Sign in with Google | |
| `SAB_GOOGLE_HOSTED_DOMAIN` | Only accounts of this Google Workspace domain | any |
| `SAB_GITHUB_CLIENT_ID`, `SAB_GITHUB_CLIENT_SECRET` | Sign in with a GitHub OAuth app. Only the primary, verified address counts | |
| `SAB_OIDC_ISSUER`, `SAB_OIDC_CLIENT_ID`, `SAB_OIDC_CLIENT_SECRET` | One OpenID Connect provider. The issuer is `https`, written exactly as the provider states it | |
| `SAB_OIDC_LABEL` | Text of its button | `Single sign-on` |
| `SAB_OIDC_SCOPES` | Scopes to ask for, with `openid` | `openid email profile` |
| `SAB_CF_ACCESS_TEAM`, `SAB_CF_ACCESS_AUD` | Cloudflare Access in front of the server: your team name and the Application Audience tag | |
| `SAB_LOGIN_ALLOW_DOMAINS` | Email domains, separated by commas, whose people become members by signing in | none |
| `SAB_LOGIN_REQUIRE_AMR`, `SAB_LOGIN_REQUIRE_ACR` | A sign-in must carry one of these values, separated by commas. GitHub sends neither | not checked |
| `SAB_REAUTH_REQUIRE_PROOF` | `true` refuses sensitive changes when the provider cannot prove a recent sign-in | `false` |
| `SAB_SESSION_IDLE_MINUTES` | A session ends after this long without a request, 5 to 1440 | 30 |
| `SAB_SESSION_MAX_HOURS` | A session ends this long after sign-in, 1 to 168 | 12 |

With `SAB_TEST_MODE=true` the issuer may be an `http` address on this computer.

## Apps with OAuth

Lets claude.ai and other apps connect after a sign-in: [guide](../guide/connect-apps.md). The same names on Cloudflare, as variables.

| Name | Meaning | Default |
|---|---|---|
| `SAB_OAUTH` | `true` switches it on. Needs a sign-in provider and, for apps on the internet, an `https` address | `false` |
| `SAB_OAUTH_CLIENT_HOSTS` | Hosts whose apps may ask, separated by commas; `*.example.com` for a domain and its subdomains | any public host |

## On Cloudflare

The same server on a Worker with D1: [guide](../guide/cloudflare.md). `pnpm cf:setup` writes what it needs. Variables go in
`vars` of `apps/worker/wrangler.deploy.jsonc`, secrets are secrets of the Worker.

| Name | Kind | Meaning | Default |
|---|---|---|---|
| `DB` | D1 binding | The database. Required | |
| `EDGE_RATE_LIMIT` | Rate Limiting binding | Limit by client address, before any database work | setup adds 600 a minute |
| `SAB_MASTER_KEY`, `SAB_MASTER_KEY_PREVIOUS` | Secret | As for `serve` | |
| `SAB_PUBLIC_URL` | Variable | As for `serve`. Required | |
| `SAB_PLAN` | Variable | `free` or `paid`, your Workers plan. Sets the default and the most of `SAB_CALL_BUDGET`, and how large an answer of a store may be | `free` |
| `SAB_ALLOWED_STORE_DOMAINS`, `SAB_AUDIT_RETENTION_DAYS`, `SAB_CALL_BUDGET`, `SAB_CONCURRENCY`, `SAB_LOG_LEVEL`, `SAB_TEST_MODE` | Variable | As above. They may only lower what the plan allows | |
| `SAB_CACHE` | Variable | As above. Between isolates it uses the Cache API, which does nothing on a `workers.dev` address | `false` |
| `SAB_WRITES`, `SAB_WRITES_EXPERIMENTAL`, `SAB_WRITE_LIMIT`, `SAB_WRITE_LIMIT_SERVER`, `SAB_WRITE_PRICE_CHANGE_PCT` | Variable | As above. On Free, a tool that writes and needs more than 6 requests is not offered | |

Of [telemetry](#telemetry), `SAB_OTEL_HEADERS` is a secret, the others are variables and `SAB_OTEL_INTERVAL_MS` stops the Worker.

`SAB_DATABASE`, `SAB_LISTEN`, `SAB_TRUSTED_PROXIES` and `SAB_ALLOW_PRIVATE_ADDRESSES` mean nothing here and stop the
Worker, which says why.

Code extensions are not a setting of the Worker: [`pnpm cf:setup --code-extensions`](../guide/cloudflare.md#code-extensions) compiles them in.

## Checking a setup

| Command | What it does |
|---|---|
| `storeadmin-bridge doctor [connection]` | Tries the settings of this environment against each store, and says why a tool is not offered |
| `storeadmin-bridge doctor --clients` | Reads the configuration files of the [MCP clients](clients.md) here and reports on the entries of this server. No network; prints no value |
| `storeadmin-bridge doctor --server <url>` | Checks a team server. With `https://<server>/w/<workspace>/mcp` and `--secret-env NAME` or `--secret-stdin` also a device token |

## Admin users and two-factor sign-in

When the store asks for no code, the server signs in by itself and renews the login.

When it does, sign in from a terminal with the same settings as the server:

```sh
storeadmin-bridge login staging
```

It asks for the Google Authenticator code and saves the login in a file only your user can read, never the password or
the code. A running server uses it from its next request. Stores end a login after one hour by default; tools then
answer `SAB_SIGN_IN_REQUIRED`. Other second factors are not supported: use an integration.

A refused user name or password is never tried again until the server restarts, because a few wrong attempts lock the
account.
