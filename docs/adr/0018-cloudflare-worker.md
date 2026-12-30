# ADR-0018: Cloudflare Worker contracts

- Status: accepted (2026-12-30)
- Date: 2026-12-30

## Context

Phase 4 serves the team server of ADR-0016 from a Cloudflare Worker with D1. Three things differ from a Node process. A
promise made in one request cannot be awaited in another (L-201). Memory belongs to one of many isolates, so a rule that must
hold everywhere lives in the database (L-202). And one invocation has hard limits. Checked in the documentation on 2026-12-30:

| Per invocation | Free | Paid |
|---|---|---|
| CPU | 10 ms | 30 s |
| Subrequests: requests to a store and calls to D1 | 50 | 10,000 |

The documentation counts calls to D1 as subrequests, and also names a limit of 1,000 for "internal services" on Free without
saying which they are. We count both kinds together against the 50: at worst a tool is missing, and no call breaks off half
way. A `batch()` is one query for D1, and a statement takes at most 100 parameters. Work goes on for at most 30 s after the answer.
The owner decided on 2026-12-30 how the first owner is made.

## Decision

**Packages.** `packages/storage-d1` (web): the SQL driver on D1. `apps/worker` (web, not published to npm): `fetch` and
`scheduled` over the unchanged HTTP app. It is deployed from a checkout of a release.

**Bindings.** `DB`, a D1 database, required. `EDGE_RATE_LIMIT`, a Rate Limiting binding, which setup adds and the Worker can do without: checked by client address
before anything else, so that a flood costs no database work.

**Settings.** Secrets: `SAB_MASTER_KEY`, `SAB_MASTER_KEY_PREVIOUS`. Variables, as in ADR-0016: `SAB_PUBLIC_URL`,
`SAB_ALLOWED_STORE_DOMAINS`, `SAB_AUDIT_RETENTION_DAYS`, `SAB_CALL_BUDGET`, `SAB_CONCURRENCY`, `SAB_LOG_LEVEL`,
`SAB_TEST_MODE`. New: `SAB_PLAN`. Those of `serve` that have no meaning here (`SAB_DATABASE`, `SAB_LISTEN`,
`SAB_TRUSTED_PROXIES`, `SAB_ALLOW_PRIVATE_ADDRESSES`) are refused with the reason, and unknown names as everywhere.

**Plan.** `SAB_PLAN` is `free` (default) or `paid`. It sets the default and the most of `SAB_CALL_BUDGET` and the size of an
answer of a store, so that the heaviest call allowed stays within the limits of the plan. Settings may only lower them. Tools
that need more requests are not offered. The numbers are derived from costs that a test measures. On `free` the list of
endpoints of a store is not read: it is megabytes of JSON. Then a tool that the store cannot run may be listed, and says so
when called.

**Start.** Each isolate starts once, at its first request: settings, key, migrations, app. Only finished values are kept. A
request that comes meanwhile looks at a plain field for up to 2 s and then starts by itself. A failed start answers 503
`SAB_SERVER_BUSY` without a reason; the log has it. The next try waits 1 s, doubling up to 60 s. Unlike `serve`, the start does
not open every secret: a wrong key shows at the first call. The addresses of stores are checked at each request.

**Client address**: `CF-Connecting-IP` only. Without it the limit of failed sign-ins blocks nobody. Do not call this Worker from
another one through a service binding: that one chooses its headers. Plain `http` is refused when the public address is `https`.

**Failed sign-ins** are counted and audited in the database up to 100 at once and then 10 a minute for each isolate, because Free
may write 100,000 rows a day. The ones beyond that are refused all the same.

**Outbound**: the `fetch` of the platform with `global_fetch_strictly_public`, no redirects. Host names are not resolved
first; a Worker does not reach private networks.

**Jobs.** One Cron Trigger every ten minutes, because an account on Free has five. Each run re-wraps a few credentials while
`SAB_MASTER_KEY_PREVIOUS` is set. The runs from 03:00 to 03:59 UTC also purge old audit rows and ended limits, in bounded batches.
`GET /admin/api/v1/key-rotation` and `admin key status` say when the previous key can be removed.

**Setup.** `pnpm cf:setup` makes the database, the configuration (`apps/worker/wrangler.deploy.jsonc`, not in git), the master
key (`apps/worker/.sab-master-key.env`, mode 0600, not in git) and the deployment. It can be run again: it never makes a second
database, and replaces a key only with `--rotate-key`, which keeps the old one. It asks before it takes a host name, and does not
take over a Worker or a database it did not make unless told to (`--adopt`).

**First owner.** The setup script writes the owner and the hash of an admin token to D1 with `wrangler` and shows the token once,
as `admin init` does. The Worker has no route for it. `--admin-token-for EMAIL` makes a new token for an owner who lost theirs.
Who can do that can already write to the database.

### Changes for every host

- **The shared limits of a store request are two database calls**: one batch takes all slots or none, one gives them back.
  They were ten. Why a slot was refused is asked only then.
- **A refused password is remembered in the database**, by credential revision. In memory only, each process or isolate
  would send it again, and a store locks an admin user after a few tries. For the same reason one request at a time signs in
  with a credential, over all processes; the others wait up to 5 s. When it was cancelled, its turn ends after the time limit
  of a request plus 10 s. A new secret, or a test by an owner that works, lifts the refusal.
- `AppDeps.awaitsAcrossRequests` (default true) is false on the Worker: only the store requests of one call queue in memory, and a request waits
  neither for the sign-in nor for the look at a store of another request.
- The versions of all extensions of a workspace are read in one query.

## Consequences

- `free` has every built-in tool, with a call budget of 8, and is for trying it out: most calls use more than its 10 ms of CPU
  (docs/reference/performance.md), which Cloudflare tolerates but does not promise. To fit the budget it looks at a store
  only when a client asks for the list of tools, and a pause a store asks for is written together with giving back the slot.
- An isolate that starts reads and parses the extensions of the workspace again. Parsed ones are kept by digest.
- Moving a database from `serve` to a Worker is not covered: people set the Worker up again.

## Alternatives

- **A one-time link for the first owner**, as in the source project. Good when the owner is somebody else, but it adds a public
  page and an unauthenticated route.
- **A Durable Object for the limits.** Exact and fast, but a second place for state. Batches in D1 are enough so far.
- **Only the Paid plan.** Simpler, but nobody could try it for free.
