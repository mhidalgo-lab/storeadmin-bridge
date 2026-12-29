# Configuration

Settings are environment variables, for one store, or a file, for several. A name the server does not know stops the
start, so a typing mistake is never ignored.

## One store

| Variable | Meaning |
|---|---|
| `SAB_URL` | Address of the storefront, such as `https://store.example.com`. `http://` only for a store on this computer |
| `SAB_CONSUMER_KEY`, `SAB_CONSUMER_SECRET`, `SAB_ACCESS_TOKEN`, `SAB_ACCESS_TOKEN_SECRET` | An integration (recommended). In the store's admin: System > Extensions > Integrations |
| `SAB_BEARER_TOKEN` | An integration token used alone. Stores refuse this by default |
| `SAB_ADMIN_USERNAME`, `SAB_ADMIN_PASSWORD` | An admin user. The password may be left out: `login` then asks for it |
| `SAB_STORE_VIEW` | Code of the store view to use when a question names none |
| `SAB_PACKS` | Packs to turn on, separated by commas. Default: all of the ones below |
| `SAB_CUSTOMER_DATA` | `true` shows personal data of customers. Default `false` |
| `SAB_PLATFORM` | `self-managed` (default) or `saas`, which is not supported yet |

Use one kind of credential. `storeadmin-bridge doctor` checks it, and the [guide](../guide/getting-started.md) lists the
permissions to give.

## Packs

| Pack | Tools |
|---|---|
| `core` (always on) | `whoami`, `list_stores` |
| `catalog` | `search_products`, `get_product`, `list_categories`, `get_attribute` |
| `orders` | `search_orders`, `get_order`, `list_order_documents` |
| `stock` | `get_stock` |
| `diagnostics` | `diagnose_product`, `diagnose_order` |

A tool is offered when its pack is on and the store has what it needs. The server looks at each store on first use, once
a day, and when `whoami` is called with `refresh`: after an upgrade nothing has to be configured.

## Several stores

`SAB_CONFIG` is the path of a YAML file. Secrets are never written in it, only the names of environment variables:

```yaml
default: staging
connections:
  staging:
    url: https://staging.example.com
    integration:
      consumer_key: ${STAGING_CONSUMER_KEY}
      consumer_secret: ${STAGING_CONSUMER_SECRET}
      access_token: ${STAGING_ACCESS_TOKEN}
      access_token_secret: ${STAGING_ACCESS_TOKEN_SECRET}
    packs: [catalog, orders]
  local:
    url: http://localhost:8480
    admin: { username: jane, password: "${LOCAL_ADMIN_PASSWORD}" }
    store_view: default
    customer_data: true
```

Other keys: `platform`, and `bearer_token` under `integration`. Without `default`, and with several stores, a call must
name one.

## For the whole server

| Variable | Meaning | Default |
|---|---|---|
| `SAB_CALL_BUDGET` | Most requests to a store in one tool call, 1 to 100 | 20 |
| `SAB_CONCURRENCY` | Most requests to a store at the same time, 1 to 25. | 3 |
| `SAB_LOG_LEVEL` | `debug`, `info`, `warn` or `error` | `info` |
| `SAB_STATE_DIR` | Folder for logins made by hand, and for what is known about each store | `~/.local/state/storeadmin-bridge`, or `%LOCALAPPDATA%` on Windows |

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
