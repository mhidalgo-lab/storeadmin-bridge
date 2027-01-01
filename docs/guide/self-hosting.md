# Self-hosting the team server

Unofficial and not affiliated with Adobe. The server only reads, until you switch on [changes](writes.md).

One server holds the credentials of your stores; each person connects with a key of their own and sees what you allow. What
it protects, and what not: [threat model](../THREAT-MODEL.md). All settings:
[configuration](../reference/configuration.md#the-team-server).

| Word | Meaning |
|---|---|
| Store | An address, such as `https://store.example.com` |
| Credential | How the server signs in to a store: an integration, an admin user without two-factor sign-in, or an [Adobe credential](cloud-service.md) |
| Workspace | What people connect to: one store with one credential, or with a [login of each person](#personal-workspaces). Staging and production are two |
| Grant | What one person may use of a workspace: packs, extensions, some websites or store views, customer data |
| Token | The key of one person for one workspace. Shown once |

Roles: an **owner** manages everything; an **admin** manages members, their grants and tokens, and the packs and extensions
of workspaces; a **member** only uses workspaces.

With a sign-in provider the server also has a [panel](#sign-in-and-the-panel) for the browser. Instead of a server of your own
it can run on [Cloudflare](cloudflare.md).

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

A store of [Adobe Commerce as a Cloud Service](cloud-service.md) (experimental) takes Adobe credentials only:

- `--kind ims --client-id <id> --org-id <id>`: an OAuth Server-to-Server credential. The secret is the client secret.
- `--kind ims-app`, with the same options: an OAuth Web App, with which each person of a
  [personal workspace](#personal-workspaces) signs in with their own Adobe ID. One per store, never the credential of a workspace.

To replace the secret, give `--client-id` and `--org-id` again.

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
- **Links to the Admin:** an owner adds `--store-admin-url https://store.example.com/admin`, and answers about a record link to
  its page there. Why some links open the dashboard: [configuration](../reference/configuration.md#links-to-the-admin).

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

- Set `SAB_TRUSTED_PROXIES=127.0.0.1` (or the address of the proxy), so that wrong tokens are counted for each client. Without it, one
  client behind a proxy with a public address can lock out all others for a minute at a time.
- With the [panel](#sign-in-and-the-panel), people need `/auth/`, `/account/`, `/assets/` and `/w/` (`/` only redirects to
  `/account`). `/admin/` holds the admin screens and the admin API: allow it only from your network, if you can.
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

With OAuth switched on, claude.ai and other apps connect without a token: [Apps with OAuth](connect-apps.md).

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
storeadmin-bridge admin extension show mage-os-rma@0.2.0 --remote
storeadmin-bridge admin workspace extension enable staging mage-os-rma@0.2.0 --yes --remote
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

### Quotas

A workspace can hold how much each person may use in a day and a month (UTC): tool calls and requests to the store
([ADR-0028](../adr/0028-grant-quotas.md)). A grant can set its own, or `unlimited`. None is set by default.

<!-- check-guide -->
```sh
storeadmin-bridge admin workspace update staging --calls-per-day 200 --upstream-per-month 20000 --remote
storeadmin-bridge admin workspace usage staging --remote
```

Only an owner can loosen a quota, of a workspace or of one person: an admin can set one and lower one. A grant that is removed
and made again keeps its own quotas and what was used.
`none` removes one from the workspace; on a grant, `inherit` goes back to the workspace. A call that no longer fits answers
`SAB_QUOTA_EXCEEDED` with when it resets. A call is admitted only while its tool's declared requests still fit. To send traces,
metrics and logs of the server to your collector: [observability](observability.md).

### Long reports as tasks (experimental)

`SAB_TASKS=true` lets a client that supports MCP Tasks start a long report or code extension, get a task at once and fetch
the result later ([what applies](../reference/configuration.md#mcp-tasks-experimental)). Run one `serve` process, or send each
client to the same one: a task is known only where it runs. Polling counts in the limits of requests a minute. The audit
log holds `tasks.create.<tool>` at the start and the row of the call when its work ends.

## 10. When somebody leaves

<!-- check-guide -->
```sh
storeadmin-bridge admin user update grace@example.com --disabled --remote
storeadmin-bridge admin user erase grace@example.com --yes --remote
```

The first closes all access with the next request and revokes tokens and apps for good, also if the person is enabled again. The second also removes the name, address, grants and tokens. When an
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

## Changes to the store

Off unless you switch it on, and then a person approves each change ([ADR-0023](../adr/0023-opt-in-writes.md)). Approving needs
the [panel](#sign-in-and-the-panel), or a workspace that lets the client ask. Every switch below must say yes:

1. **The server:** `SAB_WRITES=true`. For stores on Adobe Commerce as a Cloud Service also `SAB_WRITES_EXPERIMENTAL=true`;
   nothing there was checked on a real tenant.
2. **The workspace,** by an owner: "Allow changes to the store", and the packs that write (`order-writes`, `catalog-writes`,
   `promotion-writes`, `content-writes`).
3. **The person,** by an owner: "May propose changes" in their access, with the same packs.
4. **The device:** made by the person or an owner after the server was upgraded to 0.9, in the panel with a recent sign-in. An app gets it only when the person ticks the box for it.

With the commands:

```
storeadmin-bridge admin workspace update staging --writes --packs catalog,orders,stock,diagnostics,order-writes
storeadmin-bridge admin grant update <grant id> --writes --packs catalog,orders,stock,diagnostics,order-writes
storeadmin-bridge admin token create --user grace@example.com --workspace staging --name laptop-writes
```

`--packs` replaces the list: name the packs that are on already too, and add the one that writes. `admin workspace list` and
`admin grant list` show them.

The assistant proposes, and gets a link to `/account/approvals/<id>`. The person who asked reads the whole change there, ticks
what needs ticking, and approves after a recent sign-in. Then they tell the assistant, which calls the tool again. Nothing is sent
before that, and nothing twice. A change waits ten minutes. [Changes to the store](writes.md) says what can be changed and
what approval does not protect from.

- `--approval client` on a workspace lets the client ask in place of the page. **The server cannot tell a person from a client that
  answers by itself,** so such a device or app can then write by itself.
- An extension that declares writes stays read-only until an owner allows them in the workspace
  (`admin workspace extension writes <workspace> <extension id> --allow`). Moving to another version turns that off again.
- A person may approve `SAB_WRITE_LIMIT` (20) changes a day for each access, and the whole server `SAB_WRITE_LIMIT_SERVER` (200).
- An admin can switch all of this off, never on. A token an admin makes for somebody else never writes.
- The store's credential must have the permissions for what the tools change. Give it only those.
- The audit log has `write.proposed`, `write.approved` or `write.declined`, `write.intent` and `write.outcome`, with names and
  counts and never values. An outcome `SAB_WRITE_OUTCOME_UNKNOWN` means: look in the store.

## Sign-in and the panel

With at least one sign-in provider the server has a panel in the browser, at `SAB_PUBLIC_URL`. Owners and admins manage
the server there, including the extension library, and everybody connects their clients and, on a
[personal workspace](#personal-workspaces), adds their own store login. Without a provider there is no panel and
everything above works as before. Sessions need https.

**Enable only providers that check that a person owns their email address**: every enabled provider is trusted for every
address. Set the variables of a provider and start the server again. A provider that is half set stops the start. All
settings: [configuration](../reference/configuration.md#the-team-server).

| Provider | Register this callback address | Variables |
|---|---|---|
| Google (OAuth client, "Web application") | `<public URL>/auth/callback/google` | `SAB_GOOGLE_CLIENT_ID`, `SAB_GOOGLE_CLIENT_SECRET`; optionally `SAB_GOOGLE_HOSTED_DOMAIN` |
| GitHub (OAuth app) | `<public URL>/auth/callback/github` | `SAB_GITHUB_CLIENT_ID`, `SAB_GITHUB_CLIENT_SECRET` |
| OpenID Connect (confidential client, authorization code) | `<public URL>/auth/callback/oidc` | `SAB_OIDC_ISSUER`, `SAB_OIDC_CLIENT_ID`, `SAB_OIDC_CLIENT_SECRET`; optionally `SAB_OIDC_LABEL`, `SAB_OIDC_SCOPES` |
| Cloudflare Access | none | `SAB_CF_ACCESS_TEAM`, `SAB_CF_ACCESS_AUD` |

`<public URL>` is `SAB_PUBLIC_URL`, such as `https://bridge.example.com`. Keep client secrets where you keep the master
key, not in files of the project. With Docker, pass each variable with `-e`.

**Cloudflare Access** works when your server is reached through Cloudflare. In Zero Trust, add a self-hosted application
for the host name with the path `/auth/start/cf-access`, and a policy for who may sign in. Give the server your team name
and the application's audience (AUD) tag. The server checks the signed header Access adds, and asks your team for the
time of the login. **Do not put `/w/`, `/admin/api/` or `/healthz` behind Access**: clients and the command line send
tokens, not Access sessions.

**Who may sign in.** The first owner signs in with the email given to `admin init`. Anybody else signs in with the email
you added them with (`admin user add`, or People in the panel). With `SAB_LOGIN_ALLOW_DOMAINS=example.com`, a verified
address of that domain makes a new member, who sees nothing until given a grant. Every other sign-in is refused with the
same page; the log says why.

**Sensitive changes** (stores, credentials, roles, own store logins and the like) need a sign-in of the last ten minutes.
GitHub, and Google without `auth_time`, cannot prove one, so the trip to the provider counts;
`SAB_REAUTH_REQUIRE_PROOF=true` refuses those instead. An OpenID Connect provider has to send `auth_time`.

On the command line:

- `admin user show <email>` tells which identity a person signs in with.
- `admin user unbind <email>` removes it and ends their sessions. Their next sign-in binds again, by verified email.
- `admin session end-all` signs every browser out, yours included. Tokens keep working: revoke those apart.

## Personal workspaces

In a personal workspace nobody shares a credential. Each person adds their own login in the panel, under My workspaces:
the four values of an integration, a bearer token, or their admin user of the store with the code of Google Authenticator
where the store asks for one. **The password and the code are used once and not kept.** When the store's token ends, the
person signs in again. So a personal workspace needs a sign-in provider.

For a Cloud Service store they sign in at Adobe instead, with the `ims-app` of the store. Adobe returns to
`<SAB_PUBLIC_URL>/account/adobe/callback`, which must be `https`. The token lasts 24 hours by default.

<!-- check-guide -->
```sh
storeadmin-bridge admin workspace add --slug own --name "Own logins" --personal --store staging --packs catalog
storeadmin-bridge admin grant add --workspace own --user ada@example.com --packs catalog
storeadmin-bridge admin user show ada@example.com
storeadmin-bridge admin personal-login list
storeadmin-bridge admin session end-all --yes
```

The mode of a workspace never changes. Only the person can use their login, so nobody else can make a device token for
them there. Owners and admins see that a login exists and can take it away, with `admin personal-login delete <id>`.
Removing the grant, the workspace or the person removes it too. [Changing the master key](#12-change-the-master-key)
covers these logins.

## When something does not work

| It says | What to do |
|---|---|
| 401 `SAB_UNAUTHENTICATED` | Token wrong, ended or revoked, no grant, or another workspace: `token list` and `grant list` tell |
| 421 `SAB_HOST_REFUSED` | The proxy changes `Host`, or `SAB_PUBLIC_URL` is another address |
| 429 `SAB_RATE_LIMITED` | More than 300 requests a minute for a person or 120 for a device: wait |
| `SAB_RATE_LIMITED` in an answer | The store is busy or asked for a pause. Raise `SAB_CONCURRENCY` only if the store can take it |
| Every sign-in ends on the same refusal | The log line `sign-in refused` names the reason |
| `SAB_SIGN_IN_REQUIRED` in an answer | The person has no store login in that workspace, or it ended: they add it in the panel |
| A personal login cannot be opened at start | `admin personal-login delete <id>`, with the id the message names |
| 503 `SAB_WORKSPACE_UNAVAILABLE` | The log names the reason, such as an address that is no longer allowed |
| `SAB_STORE_NOT_GRANTED` | The person asked for a store view outside their limit, or its code was renamed in the store |
| It does not start | It names the setting, or the store or credential that is wrong. The `admin` commands still work |
