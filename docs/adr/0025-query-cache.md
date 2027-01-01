# ADR-0025: Query cache

- Status: accepted
- Date: 2027-01-01

## Context

The shape of a store (websites, store views, attributes, categories, groups) changes rarely and is read by many calls. A team
shares one credential and its request limits. On Workers an isolate sees few requests, so the small caches of one process help
little there. A cache changes what "now" means, and store data kept somewhere is a data-protection matter.

## Decision

**`SAB_CACHE`** (`true` or `false`, default `false`) on stdio, `serve` and the Worker. With it off nothing changes.

**An operation declares that it may be cached** (`cache: { ttlMs }`, only a REST `GET`, at most 10 minutes). Manifests and code
extensions have no such key. Everything not declared always asks the store.

| Operation | Lifetime | Why it may |
|---|---|---|
| `store.views`, `store.websites`, `store.groups`, `store.configs` | 5 min | Websites, stores, store views and their settings of locale, currency and address |
| `catalog.categories`, `catalog.attribute` | 5 min | The category tree; attributes and their options |
| `inventory.sources`, `inventory.stocks`, `inventory.stock_sources` | 5 min | Where stock is kept, never how much |
| `customer.groups`, `returns.attributes` | 10 min | Names behind ids; no customer in them |

**Never:** orders and their documents, customers, companies, stock and salable quantities, prices, product records, carts,
coupons and price rules, returns, content (a write here changes it), B2B catalogues, and anything of an extension. Attribute
sets have no operation of their own.

**Where.** In `runOperation`, before the call budget, the limiter and the gate: a hit costs the store nothing.

**The key** is a SHA-256 over the server version, the connection, the credential with its secrets, the address, the platform,
the operation and the whole request with store view, fields and page. What one credential was answered is never read with
another, and a changed secret reads nothing old. `customerData` is applied to a cached answer as to a fresh one. What a
person's own login was answered never leaves the process, and neither does what an admin user was answered: the key is a fast
hash, and it covers the password, which unlike the secrets a store makes can be guessed.

**Losing access.** A refused credential (401, a refused password, a sign-in that a person must repeat) drops everything kept for
the connection, wherever the session learns of it: a tool, `whoami`, the store profile or a credential test. A missing permission
(403) drops what that operation was answered. A read that was under way meanwhile is not stored. **A process or isolate drops only
what it holds itself and stops reading older shared entries only for itself: on Workers the other isolates and the Cache API go
on serving what they have until it expires** (at most 10 minutes). Accepted for these short lifetimes, and the same after a
write. What
cannot be noticed without asking, such as an integration removed in the store, is served until the entry expires. With stdio,
`logout` of a saved admin login is noticed the same way.

**What always asks the store.** Only a read tool gets a context that may read the cache. Planning, the second planning of the
claim and the read-back of a write get one without it, decided where the tool meets the store and not at each read. So do
`diagnose_order` and `diagnose_product` (they look for what is wrong now), **every call of a person with a store limit**
(whatever decides what they may see must be current, and no read then has to be marked as such), and `whoami`, `doctor`, credential tests and the store profile. A sent write drops what is kept of its connection.

**Only an answer with something in it** is kept, never an error, an empty list or a read still under way (L-201). The same read
twice inside one call is made once; calls never wait for each other.

**Bounds.** 200 entries and 8 MiB for a process (an isolate), 1 MiB an entry, the least recently used out first.

**Shared tier on Workers.** The Cache API: no binding, no D1 query, no cost. A named cache (`storeadmin-bridge-query-v1`) under
`<SAB_PUBLIC_URL>/_sab/query-cache/<digest>`, which no route serves. It is per Cloudflare location and does nothing on
`workers.dev`. Each call is a subrequest, so one tool call makes only as many as `optionalShares` in `plans.ts` leaves after
telemetry (ADR-0029), at most 20; with fewer than 2 (a read and its store) the tier is off. Without telemetry: 2 on
Free, 20 on Paid (`plans.ts`, checked by a test). A read there is only made where the call that stores the answer after a miss
is left too, so on Free one of the reads of a tool is shared, not none. D1 was rejected (queries on the way of every read) and KV needs a new binding.

**Said in the result.** `_meta["storeadmin-bridge/result"].cache = { hits, ageSeconds }` (the oldest used) and a note.

**No `refresh` argument:** a model that can go around the cache will.

## Consequences

- With the cache on, a change made in the store's Admin shows after up to the lifetime above. The lists behind store limits keep
  their own rule (ADR-0017).
- New contracts: `SAB_CACHE`, `meta.cache`. Core gains `ToolContext.queryCache` and `cacheUse`, the HTTP app `AppDeps.sharedCache`.
- CPU on the Free plan (serialising, parsing, hashing) is not measured, and the shared tier was not tried on a real Cloudflare
  account.
