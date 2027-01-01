# ADR-0028: Quotas for each grant

- Status: accepted (2027-01-01)
- Date: 2027-01-01

## Context

The team server limits requests a minute (ADR-0016) and requests to a store in one call (ADR-0010). Nothing bounds what one person
uses in a day or a month, on a store credential that many share or on the server's own platform allowance. The design is a port of
the one of `mirakl-bridge` (ADR-0001).

## Decision

**A quota** is four optional whole numbers from 1: `callsPerDay`, `callsPerMonth`, `upstreamPerDay`, `upstreamPerMonth`. A
workspace holds the default **each of its grants** gets (not a pool they share). A grant may set any field, tighter or looser, or
lift it with `"unlimited"`; a field it leaves out follows the workspace. None is set by default, and then behaviour and storage
statements are as before. There is no environment variable: quotas are records, and stdio has none.

**Periods** are UTC calendar days and months.

**What counts.** A `tools/call` naming a tool the caller is offered, whatever its outcome. Both calls of a change with approval
count, and a change that was sent settles its requests, those of the plan included, like any other call. Listing, `ping`, prompts,
`initialize` and calls of tools that are not offered never count and are never refused, so a used up quota does not lock a client
out. The panel and the admin API are not counted, and an approval on the panel sends nothing. Looks at a store (ADR-0016) are not
calls and are not counted; a refused call may still cause one.

**One statement.** The table `quota_usage` holds one row for each grant and UTC day; a month is the sum of its days. Check and
charge are one `INSERT ... ON CONFLICT` whose condition reads the current counts, so two callers cannot both take the last unit.

**Requests to the store** are known only after the call. The charge **reserves the declared cost** of the tool (ADR-0010; for a
person with a store limit, the cost of the limited form) and admits the call only while `used + reserved <= quota`. After the call
the reservation becomes what was really made, the number of the audit row, in the same batch as that row. A call that ends before
its tool runs gets the reservation back; the call stays counted.

**Bounds.**

- Tool calls are never over the quota.
- Requests are over it only when a call makes more than it declares: retries and signing in are not in the cost. The excess of
  one call is at most `SAB_CALL_BUDGET + 1 - cost` where signing in adds one request, and it is a bound for each call: calls that
  run at the same time add up.
- A reservation is careful: a call is refused when fewer requests are left than its tool may make.
- If the settlement is lost (storage fails, or the platform ends the invocation), the reservation stays.
- A call counts in the day it was admitted.

**Refusal.** A tool error `SAB_QUOTA_EXCEEDED` (new, fault of the caller) that names the quota, its limit and when it resets; of
several, the one that resets last. Nothing is sent to the store. At most one audit row for a grant and minute. A set quota that
cannot be checked refuses the request (`SAB_SERVER_BUSY`, 503).

**Who sets them.** Owners and admins. **Loosening any quota is for owners only** (decided 2027-01-01). What counts is what applies
to a grant, its own value or else that of the workspace, before and after: an admin may set and lower, and is refused what would
make it higher, unlimited or removed. `unlimited` is refused also where nothing applies yet, as it would outlast a quota set
later. This holds for a new grant too: a value above the workspace's is refused, and where the workspace has none any number is a
tightening. For a workspace's own quotas: an admin may set one where there is none and lower one. An admin also cannot change
their own grant or that of an owner, and cannot set quotas while making their own grant. The check and the write are one step
(the write holds only while the quotas that were read are still there; otherwise 409), so an owner who lowers meanwhile is not
undone. Changes are audited as `workspace.quotas` and `grant.quotas`.

**Removing access.** Anyone who may remove a grant still may. A removed grant leaves its own quotas and its id behind (a row of
`settings`, gone with the person or the workspace), and a grant made again for the same person and workspace **continues where it
was**: same own quotas, same counts. For an admin, quotas sent with it are a change of those.

**What stays possible**, because the alternative would take ordinary work from admins:

- A new account for the same person (an admin can add people, or erase one and add them again) has its own grant, with the
  workspace's quota and nothing counted. A quota is for each grant, not for a human being.
- A value an admin sets that is as high as the workspace's is the grant's own, and stays when an owner later lowers the
  workspace's.
- An admin can delete a workspace with its quotas; only an owner can make another, on any credential.

Roles change nothing here: no quota depends on one, and a grant cannot move to another person or workspace.

**Surfaces (public contract).**

- Admin API: `quotas` on `POST` and `PATCH` of `/workspaces` and `/grants` (in a change, a field left out is kept and `null`
  removes it; grants also take `"unlimited"`); `GET /workspaces/:id/usage`, a page of grants with the quotas that apply and the
  counts of the current periods.
- CLI: `--calls-per-day`, `--calls-per-month`, `--upstream-per-day`, `--upstream-per-month` on `workspace add|update` and
  `grant add|update`; `admin workspace usage <slug|id>`.
- Panel: a form on the workspace and grant pages, and `/admin/workspaces/:id/usage`. E-mail addresses come from the first 100
  users; others show by id.
- `whoami`: when a quota applies, a note and `structuredContent.quota`, this call counted with its declared cost.

**Retention.** Counters hold grant ids and numbers. The purge that removes expired limit rows deletes those of past months, in the
same batch.

**Workers (amends ADR-0018).** A call on a grant with a quota makes one more D1 query (the charge; the settlement is in the batch of
the audit row). The derivation counts it for every plan, since any deployment may set a quota. On Free the call budget stays 8
(48 of 50 subrequests) and the ceiling of a write 6 (47), so every built-in tool stays offered.

**MCP Tasks** (later): the route calls one function when a call ends, which settles. A task has to call it when its work ends.

## Consequences

- Only calls made while a quota applies are counted.
- A person with grants on two workspaces has two quotas, even on one credential.
- A change approved while quota remained is not sent if the quota is full when the client calls again.
