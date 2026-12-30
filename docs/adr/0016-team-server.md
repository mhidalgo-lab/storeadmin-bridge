# ADR-0016: Team server contracts

- Status: accepted (2026-12-30); how slots are taken and refused passwords remembered: ADR-0018
- Date: 2026-12-30

## Context

Phase 3 adds `storeadmin-bridge serve`: one server for a team, with the credentials of the stores in one place and a
personal key for each person. Its addresses, token formats, environment names and access model are public contracts. It is a
port of the team server of `mirakl-bridge` (ADR-0001), changed where stores, packs and extensions differ. The owner decided
the first two points below on 2026-12-30.

## Decision

**A workspace is one store connection**: one address, one credential, one default store view. A project with production and
staging has two workspaces. Access, extensions, limits and audit then always belong to one store.

**Credentials**: integration (OAuth 1.0a), bearer token, and an admin user of a store without two-factor sign-in, such as
staging. A login that needs a code is refused when it is added. Personal logins, with the code typed in the browser, come
with the panel (P5-05). A credential is tried before it is stored.

**Packages.** `packages/storage` (web): records, schema and queries over a small SQL driver. `packages/storage-sqlite`
(Node): the driver. `packages/auth` (web): sealing, tokens, resolver. `packages/http-app` (web): the Hono app. The CLI
bundles them. Core knows nothing of storage or HTTP.

**Addresses.** `/w/<slug>/mcp` (Streamable HTTP, stateless, both protocol eras), `/healthz` (`ok`), `/admin/api/v1/...`.
Nothing else is served. A JSON-RPC batch is refused, so that limits and audit count single calls.

**Tokens.** Device `sabd_` and admin `saba_`, then 43 base64url characters (32 random bytes), sent as
`Authorization: Bearer`. Only the SHA-256 is stored; shown once. A device token opens one workspace for one person, for 90
days by default (admin: 30), at most 10 live ones of each kind per person. Every refusal is the same 401.

**Secrets at rest.** AES-GCM with a data key per secret. The associated data binds the credential id, the id and address of
its store, the sign-in kind and the user name (a JSON array with a version tag), so that a stored secret cannot be sent to
another address by writing to the database alone. The data key is wrapped by the master key, `SAB_MASTER_KEY=v<N>:<base64url of 32 bytes>`. Old keys during a rotation: `SAB_MASTER_KEY_PREVIOUS`. A
missing or wrong key stops the start.

### Access

| Level | Who | What |
|---|---|---|
| Installed | Owner | A version of an extension, identified by its digest. Turns nothing on |
| Workspace | Admin; an owner makes it and picks its credential | Packs, and extensions at a pinned version. Moving to another version, or back, is one change per workspace |
| Grant | Admin | Packs and extensions of that workspace for one person, and optionally a store limit (ADR-0017) |
| Store | Nobody here | The permissions of the credential and the endpoints of the store (ADR-0013) |

- Effective is what every level allows. What is off is not registered: not listed, not callable, not named in an error.
- **Switching an extension on gives it to nobody.** Switching it off takes it from every grant of the workspace.
- **Customer data** needs both the workspace and the grant. Only an owner can switch it on, or change the store limit of a
  grant that has it; an admin can switch it off.
- **A token that an admin makes for somebody else never shows customer data**, also when it is switched on later: the admin
  could have kept a copy. The person, or an owner, makes one that does. Every token says who made it.
- Only an owner makes workspaces and manages stores, credentials, installed extensions, owners and admins. At least one owner stays.
- An installed version never changes. The same version number with another digest is refused. A version that a workspace
  uses, or could go back to, cannot be uninstalled.
- A change that would make the tool list of a workspace larger than 60,000 characters is refused.
- Nobody learns of an extension that is not on in their workspace. `whoami` suggests only those that come with the package.
- There are no per-project settings of extensions (ADR-0014).

### Limits

Per minute: 300 MCP requests a person, 120 a device, 120 admin requests a token, 30 failed sign-ins a client address. Request
body 1 MiB, one request 120 s. Per credential, across processes: `SAB_CONCURRENCY` requests in flight, of which one person
may hold all but one, and a shared pause after the store asks for one (`Retry-After`). When the limits cannot be checked, the
request is refused.

### Audit

One row for each tool call, admin change and refused sign-in: who, when, workspace, tool, argument names, outcome, number of
store requests, and for tools of an extension its id, version and digest. A call of a tool the person does not have is
recorded as `SAB_NOT_SUPPORTED`. Never values, answers or secrets. An admin change
and its row are written together or not at all. Kept 90 days (`SAB_AUDIT_RETENTION_DAYS`).

### Addresses of stores

`https` only, checked when saved, at every start and again before requests. A host that is or resolves to a private address
is refused unless `SAB_ALLOW_PRIVATE_ADDRESSES`. `SAB_ALLOWED_STORE_DOMAINS` optionally limits the hosts. Unlike in the
source project the list is empty by default, because stores have their own domains and only an owner adds one.

### Environment of `serve`

`SAB_DATABASE`, `SAB_MASTER_KEY`, `SAB_MASTER_KEY_PREVIOUS`, `SAB_PUBLIC_URL`, `SAB_LISTEN` (`127.0.0.1:8787`),
`SAB_TRUSTED_PROXIES`, `SAB_ALLOWED_STORE_DOMAINS`, `SAB_ALLOW_PRIVATE_ADDRESSES`, `SAB_AUDIT_RETENTION_DAYS`,
`SAB_TEST_MODE` (loopback stores, tests only), and the limits of stdio. The remote admin CLI reads `SAB_ADMIN_URL` and
`SAB_ADMIN_TOKEN`. Secrets come from the environment or standard input, never from arguments.

The client address is the one of the socket, or what a proxy in `SAB_TRUSTED_PROXIES` reports. When such a proxy reports
that the client used plain `http` and the public address is `https`, the request is refused.

### Error codes

Tool results: `SAB_RATE_LIMITED` (a limit of this server) and `SAB_STORE_NOT_GRANTED` (ADR-0017). HTTP, body
`{"error":{"code","message","hint"}}`: `SAB_UNAUTHENTICATED` 401, `SAB_FORBIDDEN` 403, `SAB_ORIGIN_REFUSED` 403,
`SAB_CONFLICT` 409, `SAB_PAYLOAD_TOO_LARGE` 413, `SAB_UNSUPPORTED_MEDIA_TYPE` 415, `SAB_HOST_REFUSED` 421,
`SAB_WORKSPACE_UNAVAILABLE` 503, `SAB_SERVER_BUSY` 503, `SAB_REQUEST_TIMEOUT` 504, `SAB_RESPONSE_TOO_LARGE` 502, and the
tool codes where they fit.

## Consequences

- Left out of the port: pass-through keys (personal logins come in P5-05), sign-in and panel (phase 5), OAuth (phase 6),
  writes, quotas, query cache, telemetry, config transfer.
- Phase 4 adds a D1 driver and reuses the rest.
- A project with several stores needs several entries in the MCP client.
- The name of a store is looked up by the check (kept 60 s) and again by the connection, so a name that changes in between
  gets through. The guide says to close private ranges in the firewall. Public IP addresses and other ports are allowed.
- In one process each person queues for themselves in front of the shared limits; between processes a request waits up to
  10 s for a slot and is then refused with a time to try again.
- What a server knows of a store is looked at once a day, and at most every ten minutes when somebody asks with `whoami`. A
  look sends one request at a time, each in a slot of the shared limits, and is not counted in the audit row of the call.

## Alternatives

- **Several stores in a workspace.** One entry per project, but every switch, grant and limit would need a store too.
- **Settings instead of digests to pin.** A version number alone does not say that the text is the reviewed one.
