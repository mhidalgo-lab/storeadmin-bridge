# The team server on Cloudflare

Unofficial and not affiliated with Adobe. The server only reads, until you switch on [changes](writes.md).

The same team server as [`storeadmin-bridge serve`](self-hosting.md), on a Cloudflare Worker with a D1 database: nothing
of yours has to run or to be updated at night. Words, roles, grants and tokens are as in the
[self-hosting guide](self-hosting.md); this page says what differs. Contracts:
[ADR-0018](../adr/0018-cloudflare-worker.md). Its commands are not run by `pnpm check:guide`, which would need an account.

A Worker does not reach private networks, so every store needs a public `https` address.

## Free or Paid

| | Workers Free | Workers Paid |
|---|---|---|
| For | Trying it out | Regular use |
| One call | 10 ms of CPU, 50 subrequests | 30 s of CPU, 10,000 subrequests |
| Tools | All built-in ones. Of an extension, those that need at most 8 requests | All |
| Requests to a store in one call (`SAB_CALL_BUDGET`) | 8, or fewer | 20, up to 100 |
| What the store can run | Read when a client asks for its tools, without the list of endpoints: a tool the store cannot run may be listed, and says so when called | Read with the list of endpoints |
| One answer of a store | 1 MB | 4 MB |

On Free, D1 also allows 100,000 rows written a day for the whole account, and Workers 100,000 requests a day. **Most calls
use 8 to 27 ms of CPU, more than the 10 ms of Free** ([measured](../reference/performance.md)). Cloudflare let them pass when we
measured, but may stop them (`exceededCpu` in the log), so use Paid for anything people rely on. Figures of Cloudflare:
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/),
[D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/).

## 1. Set up

You need a Cloudflare account, Node 24 or later, pnpm, and a checkout of a
[release](https://github.com/mhidalgo-lab/storeadmin-bridge/releases) of this repository.

```sh
pnpm install
pnpm --filter @storeadmin-bridge/worker exec wrangler login
pnpm cf:setup                # on Workers Paid: pnpm cf:setup --plan paid
```

With more than one Cloudflare account, set `CLOUDFLARE_ACCOUNT_ID` first. Setup:

1. creates the D1 database, or uses the one it made before;
2. writes `apps/worker/wrangler.deploy.jsonc` and deploys;
3. makes the master key, puts it in `apps/worker/.sab-master-key.env` (readable by you only) and stores it as a secret of
   the Worker;
4. waits for `/healthz`;
5. asks for your name and email, makes you the first owner and shows your **admin token once**.

**Copy the master key into a password manager.** Without it the stored credentials cannot be read. Both files stay out of
git. On another computer, copy `wrangler.deploy.jsonc` there first. Without it setup stops when it finds the Worker or the
database, so that it does not take over those of somebody else. One person at a time runs setup.

Run it again whenever it stops halfway, or to apply a change: it keeps the database, the key, the names and what you added
to the configuration. Options: `pnpm cf:setup --help`.

**Lost the admin token?** `pnpm cf:setup --admin-token-for you@example.com` makes a new one, for owners only. There is no
page or route for this: whoever can write to the database can do it.

## 2. Stores, workspaces and people

Manage the server from your computer with the CLI (`npm install -g storeadmin-bridge`):

```sh
export SAB_ADMIN_URL=https://storeadmin-bridge.<your-subdomain>.workers.dev
export SAB_ADMIN_TOKEN=...     # keep it out of your shell history
storeadmin-bridge admin store add --name staging --url https://staging.example.com
storeadmin-bridge admin credential add --store staging --name staging-read --kind oauth --secret-stdin
storeadmin-bridge admin workspace add --slug staging --name "Staging" --credential staging-read --packs catalog,orders,stock
storeadmin-bridge admin user add --name "Grace Example" --email grace@example.com
storeadmin-bridge admin grant add --workspace staging --user grace@example.com --packs catalog,orders
storeadmin-bridge admin token create --user grace@example.com --workspace staging --name laptop --token-only
```

Store limits, customer data, extensions, the audit log and people who leave are as in the
[self-hosting guide](self-hosting.md#4-a-workspace-and-its-people).

## 3. Connect

Each person adds `https://<your address>/w/staging/mcp` with their token as a header. In Claude Code, with the token in
`BRIDGE_TOKEN`:

```sh
claude mcp add --transport http staging https://<your address>/w/staging/mcp --header "Authorization: Bearer $BRIDGE_TOKEN"
```

With OAuth switched on, claude.ai and other apps connect without a token: [Apps with OAuth](connect-apps.md).

## Sign-in and the panel

The panel and who may sign in are as in the [self-hosting guide](self-hosting.md#sign-in-and-the-panel), with the same
variables and callback addresses (`https://<your address>/auth/callback/google`, `github` or `oidc`). The first owner
signs in with the email given to setup. If you will use your own domain, set it up first.

1. Register the callback address at the provider.
2. Store the client secret as a secret of the Worker. Type it when asked:

   ```sh
   pnpm --filter @storeadmin-bridge/worker exec wrangler secret put SAB_GOOGLE_CLIENT_SECRET --config wrangler.deploy.jsonc
   ```

3. Add the rest to `vars` of `apps/worker/wrangler.deploy.jsonc`, and run `pnpm cf:setup` right away:

   ```jsonc
   "vars": {
     "SAB_PUBLIC_URL": "<as setup wrote it>",
     "SAB_PLAN": "<as setup wrote it>",
     "SAB_GOOGLE_CLIENT_ID": "<client id>"
   }
   ```

Between steps 2 and 3 the provider is half set, and the Worker answers 503. Never put a client secret in the file: setup
refuses it. Later runs of setup keep your variables, and the secret stays with the Worker.

**Cloudflare Access** has no secret: add `SAB_CF_ACCESS_TEAM` and `SAB_CF_ACCESS_AUD` to `vars`, and protect only the path
`/auth/start/cf-access` of the Worker's host. Do not put `/w/`, `/admin/api/` or `/healthz` behind Access.

People need `/auth/`, `/account/`, `/assets/` and `/w/`. `/admin/` holds the admin screens and the admin API: you may
close it with a rule of your zone or with Access, but the command line needs `/admin/api/` with its token.

## Your own domain

The domain has to be a zone of your Cloudflare account. **DNS records the host name has now are replaced**, also when another
Worker or website uses it, so setup asks first:

```sh
pnpm cf:setup --public-url https://bridge.example.com
```

Cloudflare makes the DNS record and the certificate, and the `workers.dev` address is turned off. Then give people the new
address; their tokens stay. See [Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).

The Worker refuses plain `http` by itself. The zone setting
[Always Use HTTPS](https://developers.cloudflare.com/ssl/edge-certificates/additional-options/always-use-https/)
(SSL/TLS, Edge Certificates) redirects instead, for every host of the zone. With it, a client set up with `http` by mistake
keeps working and keeps sending its token unencrypted first; without it, the mistake shows. Turn it on if the rest of the
zone needs it.

## Settings

Settings that are not secrets go in `vars` of `apps/worker/wrangler.deploy.jsonc`; then run `pnpm cf:setup` again. It keeps `vars`, `ratelimits`,
`observability`, `placement`, `limits`, `logpush`, `tail_consumers` and `account_id`; the rest comes from the release. Names:
[configuration](../reference/configuration.md#on-cloudflare).

### Telemetry

Off by default. Put `"SAB_OTEL": "true"` and `"SAB_OTEL_ENDPOINT"` in `vars`, and run `pnpm cf:setup` with `SAB_OTEL_HEADERS` in
its environment if your collector needs a key: it is stored as a secret. On Free there is room to send two signals of three:
[observability](observability.md).

### Changes to the store

Off by default. Put `"SAB_WRITES": "true"` in `vars`, run `pnpm cf:setup` again, and switch it on for a workspace and a person:
[self-hosting](self-hosting.md#changes-to-the-store). On Free, a tool that writes is offered only when it needs at most 6 requests to
the store; the others need Paid. No built-in tool needs more; some of an extension may.

### Code extensions

[Code extensions](code-extensions.md) run with all the rights of the Worker, on the data of every workspace. Workers cannot load
code while they run, so it is compiled in:

```sh
pnpm cf:setup --code-extensions ../my-extensions/extension.ts,my-package
```

Give files, or names of packages that are installed in the repository (`pnpm add -w my-package`). The command loads each one on
your computer to check it, which runs it, then writes `apps/worker/code-extensions.generated.ts` (not in git) and deploys.
**Give the option at every run**, updates included: without it the Worker holds none, and their tools go away.

Your code runs in the Workers runtime, not in Node:

- No `node:` modules, no files, no `process`.
- No `eval` and no `new Function`.
- Nothing at the top of a module may open a connection, set a timer or ask for random values.
- A Worker has 1 second of CPU to start, and every isolate runs the top of each module again. Keep it small, and import little.
- What a rejected promise that nobody handles says may reach the logs of Cloudflare.

### Query cache

Off by default. `"SAB_CACHE": "true"` in `vars` keeps what [changes rarely](../reference/configuration.md#query-cache) for a few
minutes. Isolates share it through the Cache API only on your own domain, not on `workers.dev`. On Free there is room for the
Cache API or for telemetry, not both: with `SAB_OTEL` on, each isolate keeps its own answers only, and the log says so.

A refused credential or a change made through the server empties the cache of the isolate that saw it, and no other. The others,
and the Cache API, can serve what they kept until it expires, at most 10 minutes. Where that is too long after you take access
away, leave `SAB_CACHE` off.

### The limit at the edge

Every request, also one with a wrong token, costs database work. So a
[rate limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) named
`EDGE_RATE_LIMIT` is checked first. Setup adds it: 600 requests a minute from one client address, and `429` above that.

Pages of the panel and their files count too. An office behind one address shares the limit. To change it, edit `limit` in `apps/worker/wrangler.deploy.jsonc` and run
`pnpm cf:setup` again:

```jsonc
"ratelimits": [
  { "name": "EDGE_RATE_LIMIT", "namespace_id": "<keep the number>", "simple": { "limit": 1200, "period": 60 } }
]
```

`period` is 10 or 60 seconds. `"ratelimits": []` turns the limit off. Setup makes `namespace_id` from the name of the Worker;
if another limit of your account has the same number, the two share their counters, so choose another one. Cloudflare counts
in each of its locations apart, and not exactly: some requests above the limit get through.

## Update to a new release

```sh
git fetch --tags && git checkout <new release tag>
pnpm install && pnpm cf:setup
```

The Worker brings the database up to date at its next request. An older release may then refuse it, so note the time
before you update: see Backups.

## Change the master key

```sh
pnpm cf:setup --rotate-key
```

This makes a new key, saves both in the key file (the old one also in a file of its own), and gives the Worker both. Put the
new key in your password manager, and keep the old one there while old backups may be needed. When the command stops halfway,
run it again. The Worker re-seals a few credentials every ten minutes:

```sh
storeadmin-bridge admin key status
```

When it says `complete` for the new version (for a minute it may still tell of the old one):

```sh
pnpm cf:setup --finish-rotation
```

If a key leaked together with the database, make new integrations in the stores too.

## Backups

D1 keeps its own history ([Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)): any minute of the
last 7 days on Free, 30 on Paid. Restoring overwrites the database:

```sh
pnpm --filter @storeadmin-bridge/worker exec wrangler d1 time-travel restore storeadmin-bridge \
  --timestamp=2026-12-30T12:00:00Z --config wrangler.deploy.jsonc
```

The master key is not in it: keep it apart. A database restored to before a key change needs the old key.

## Logs

```sh
pnpm --filter @storeadmin-bridge/worker exec wrangler tail --config wrangler.deploy.jsonc
```

This shows what happens from now on. The stored ones are in the dashboard, under the Worker, when `observability` is on in
the configuration. Cloudflare's own line for each request is off, and query strings are removed, because they would hold sign-in codes
and tokens. If you wrote your own `observability`, set `redact_query_string` to `true` and `logs.invocation_logs` to `false` there too.
Who called what is in `storeadmin-bridge admin audit list`.

## Remove everything

```sh
pnpm --filter @storeadmin-bridge/worker exec wrangler delete --config wrangler.deploy.jsonc
pnpm --filter @storeadmin-bridge/worker exec wrangler d1 delete storeadmin-bridge --config wrangler.deploy.jsonc &&
  rm apps/worker/wrangler.deploy.jsonc apps/worker/.sab-master-key.env*
```

The database cannot be used without the key, but delete the integrations in your stores as well.

## When something does not work

| It says | What to do |
|---|---|
| `wrangler is not signed in` | Run the `wrangler login` command of step 1 |
| A deploy asks for a `workers.dev` subdomain | Open Workers & Pages in the dashboard once, then run setup again |
| `no Cron Trigger left` | Free allows 5 per account: remove one elsewhere, or move to Paid |
| `does not answer at .../healthz` | A new address or certificate takes some minutes: run setup again |
| `the database holds credentials` | The Worker lost its secret. Give the key it had with `--key-file` |
| `This account already has` | See the message: other names, the missing file, or `--adopt` |
| `does not have the database` | Another Cloudflare account: set `CLOUDFLARE_ACCOUNT_ID` |
| 503 `SAB_SERVER_BUSY` on every request | The Worker could not start: `wrangler tail` names the setting, such as a provider that is half set |
| 421 `SAB_HOST_REFUSED` | The address is not `SAB_PUBLIC_URL`: use that one, or change it with `--public-url` |
| `exceededCpu`, or errors about daily D1 limits | The Free plan is too small for your use: move to Paid, `pnpm cf:setup --plan paid` |
| 401 `SAB_UNAUTHENTICATED` and the other tool errors | As in the [self-hosting guide](self-hosting.md#when-something-does-not-work) |
