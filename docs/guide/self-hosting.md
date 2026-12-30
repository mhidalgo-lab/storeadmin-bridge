# Self-hosting the team server

Unofficial and not affiliated with Adobe. The server only reads.

One server holds the credentials of your stores; each person connects with a key of their own and sees what you allow. What
it protects, and what not: [threat model](../THREAT-MODEL.md). All settings:
[configuration](../reference/configuration.md#the-team-server).

| Word | Meaning |
|---|---|
| Store | An address, such as `https://store.example.com` |
| Credential | How the server signs in to a store: an integration, or an admin user without two-factor sign-in |
| Workspace | What people connect to: one store with one credential. Staging and production are two |
| Grant | What one person may use of a workspace: packs, extensions, some websites or store views, customer data |
| Token | The key of one person for one workspace. Shown once |

Roles: an **owner** manages everything; an **admin** manages members, their grants and tokens, and the packs and extensions
of workspaces; a **member** only uses workspaces.

Instead of a server of your own it can run on [Cloudflare](cloudflare.md).

You need Node 24 or later (`npm install -g storeadmin-bridge`) or Docker, a name with https in front of the server, and an
integration in each store: [how to make one](getting-started.md#1-create-an-integration-in-the-store).

The blocks below are run by `pnpm check:guide`, against an invented store.

## 1. Settings

<!-- check-guide -->
```sh
export SAB_DATABASE="$PWD/bridge.db"
export SAB_PUBLIC_URL=https://bridge.example.com
export SAB_MASTER_KEY="$(storeadmin-bridge admin key generate)"
```

**Keep the master key in a password manager, apart from backups of the database.** Without it the stored credentials cannot
be read, and with both anyone can read them.

## 2. The first owner

<!-- check-guide -->
```sh
OWNER_TOKEN="$(storeadmin-bridge admin init --name "Ada Example" --email ada@example.com --token-only)"
```

This works once. The token lasts 30 days and is only needed to [manage from another computer](#7-manage-from-another-computer):
on the server itself, whoever can read the database and the master key acts as the first owner.

## 3. A store and its credential

Put the four values of the integration into the environment, never on the command line: `STAGING_CONSUMER_KEY`,
`STAGING_CONSUMER_SECRET`, `STAGING_ACCESS_TOKEN` and `STAGING_ACCESS_TOKEN_SECRET`. Or use `--secret-stdin`, which asks for
them.

<!-- check-guide -->
```sh
storeadmin-bridge admin store add --name staging --url https://staging.example.com
storeadmin-bridge admin credential add --store staging --name staging-read --kind oauth --secret-env STAGING
```

The credential is tried first, and not saved when the store refuses it. For an admin user:
`--kind admin --username <name>`; one whose store asks for a code cannot be used.

## 4. A workspace and its people

<!-- check-guide -->
```sh
storeadmin-bridge admin workspace add --slug staging --name "Staging" --credential staging-read --packs catalog,orders,stock
storeadmin-bridge admin user add --name "Grace Example" --email grace@example.com
storeadmin-bridge admin grant add --workspace staging --user grace@example.com --packs catalog,orders
GRACE_TOKEN="$(storeadmin-bridge admin token create --user grace@example.com --workspace staging --name laptop --token-only)"
```

- **Some websites only:** add `--website <code>` or `--store-view <code>` to the grant, as often as needed. Codes, not names.
  When a code is renamed in the store, change it here too.
- **Customer data** is hidden. To show it, an owner adds `--customer-data` to both the workspace and the grant. A token made
  by an admin for somebody else never shows it: an owner makes a new one.

## 5. Start it

<!-- check-guide -->
```sh
storeadmin-bridge serve
curl -fsS http://127.0.0.1:8787/healthz
```

It listens on this computer only (`SAB_LISTEN`), without https. Put a reverse proxy in front that has the certificate and
**keeps the `Host` header**. With Caddy:

```
bridge.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

With nginx, set `proxy_set_header Host $host;`, `X-Forwarded-For $proxy_add_x_forwarded_for` and
`X-Forwarded-Proto $scheme`, and `proxy_read_timeout 130s`. Then:

- Set `SAB_TRUSTED_PROXIES=127.0.0.1` (or the address of the proxy), so that wrong tokens are counted for each client.
- Allow `/admin/` only from your network, if you can.
- **Close private networks for outgoing connections of this server** in its firewall, unless your stores are there. The
  server refuses private addresses itself, but a name can change between its check and the connection.

### With Docker

Build the image from the source with `docker build -f docker/Dockerfile -t storeadmin-bridge .`. With the settings of step
1 in the environment:

```sh
docker run -d --name bridge --restart unless-stopped --read-only --cap-drop ALL --security-opt no-new-privileges \
  -v bridge-data:/data -p 127.0.0.1:8787:8787 \
  -e SAB_DATABASE=/data/bridge.db -e SAB_LISTEN=0.0.0.0:8787 -e SAB_PUBLIC_URL -e SAB_MASTER_KEY \
  storeadmin-bridge serve
docker exec bridge /nodejs/bin/node /app/dist/index.mjs admin user list
```

Use the second form for every `admin` command. For secrets add `-i` and `--secret-stdin`.

## 6. Connect

Each person adds the address `https://bridge.example.com/w/staging/mcp` to their client, with their token as a header. In
Claude Code, with the token in `BRIDGE_TOKEN`:

```sh
claude mcp add --transport http staging https://bridge.example.com/w/staging/mcp --header "Authorization: Bearer $BRIDGE_TOKEN"
```

To see that it answers:

<!-- check-guide -->
```sh
curl -fsS https://bridge.example.com/w/staging/mcp \
  -H "Authorization: Bearer $GRACE_TOKEN" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_products","arguments":{}}}' | grep -q MUG-1
```

## 7. Manage from another computer

The same commands work over https, with `SAB_ADMIN_URL` and `SAB_ADMIN_TOKEN` in place of the database and the master key:

<!-- check-guide -->
```sh
export SAB_ADMIN_URL=https://bridge.example.com
export SAB_ADMIN_TOKEN="$OWNER_TOKEN"
storeadmin-bridge admin user list --remote
```

## 8. Extensions

An owner installs a version, which turns nothing on. It is switched on for a workspace, and then given to people.
**Read what `extension show` prints first**: the model trusts these texts.

<!-- check-guide -->
```sh
storeadmin-bridge admin extension install mage-os-rma --remote
storeadmin-bridge admin extension show mage-os-rma@0.1.0 --remote
storeadmin-bridge admin workspace extension enable staging mage-os-rma@0.1.0 --yes --remote
storeadmin-bridge admin grant add --workspace staging --user ada@example.com --extensions mage-os-rma --remote
```

For a new version: `extension install`, then `workspace extension update` in one workspace after another. It shows what
changes. `workspace extension rollback` goes back. `disable` takes it from everybody.

## 9. Who did what

<!-- check-guide -->
```sh
storeadmin-bridge admin audit list --workspace staging --remote
```

Names of tools and of arguments, never values. Kept 90 days.

## 10. When somebody leaves

<!-- check-guide -->
```sh
storeadmin-bridge admin user update grace@example.com --disabled --remote
storeadmin-bridge admin user erase grace@example.com --yes --remote
```

The first closes all access with the next request. The second also removes the name, address, grants and tokens. When an
admin or owner leaves, also look at `token list` for the tokens they made for others.

## 11. Backup and upgrade

Back on the server itself. Stop it, copy the database file, start it again:

<!-- check-guide -->
```sh
unset SAB_ADMIN_URL SAB_ADMIN_TOKEN
# Stop the server
cp "$SAB_DATABASE" "$SAB_DATABASE.backup"
chmod 600 "$SAB_DATABASE.backup"
```

It holds names, grants and sealed credentials. To go back, put the copy in place with the same master key, and delete files
next to it that end in `-wal` and `-shm`. Before an upgrade make a copy: the new version may change the file, and an older one
then refuses it.

## 12. Change the master key

<!-- check-guide -->
```sh
export SAB_MASTER_KEY_PREVIOUS="$SAB_MASTER_KEY"
export SAB_MASTER_KEY="$(storeadmin-bridge admin key generate --version 2)"
storeadmin-bridge admin key rotate
unset SAB_MASTER_KEY_PREVIOUS
storeadmin-bridge serve
```

Old backups still need the old key. If it leaked together with a database, make new integrations in the stores too.

## When something does not work

| It says | What to do |
|---|---|
| 401 `SAB_UNAUTHENTICATED` | Token wrong, ended or revoked, no grant, or another workspace: `token list` and `grant list` tell |
| 421 `SAB_HOST_REFUSED` | The proxy changes `Host`, or `SAB_PUBLIC_URL` is another address |
| 429 `SAB_RATE_LIMITED` | More than 300 requests a minute for a person or 120 for a device: wait |
| `SAB_RATE_LIMITED` in an answer | The store is busy or asked for a pause. Raise `SAB_CONCURRENCY` only if the store can take it |
| 503 `SAB_WORKSPACE_UNAVAILABLE` | The log names the reason, such as an address that is no longer allowed |
| `SAB_STORE_NOT_GRANTED` | The person asked for a store view outside their limit, or its code was renamed in the store |
| It does not start | It names the setting, or the store or credential that is wrong. The `admin` commands still work |
