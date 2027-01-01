# ADR-0030: MCP Tasks for calls that can take long (experimental)

- Status: accepted (2027-01-01)
- Date: 2027-01-01

## Context

A report or a code extension can take longer than a client is willing to wait for one `tools/call`. In the MCP
TypeScript SDK 2.6.0, Tasks are the extension `io.modelcontextprotocol/tasks` with an experimental API: a server answers
`tools/call` with a handle and the client polls `tasks/get`, or calls `tasks/cancel`. It exists only on protocol
revision 2026-07-28 and only for a request that declares the extension. There is no `tasks/list`, and the SDK sends no
status notifications: there is a `statusMessage` that the client reads by polling. The design is a port of the one of
`mirakl-bridge` (ADR-0001), with records and results kept in memory.

## Decision

**Setting.** `SAB_TASKS` (default false), on stdio and on `serve`. Experimental: the SDK API it uses may change in a
minor release. With it off, or for a client that does not declare the extension, everything is as before.

**The Worker does not offer Tasks** and refuses `SAB_TASKS`. After a response a Worker may run for a short time only,
then the work is cancelled with no chance to record it, and the next request can reach another isolate.

**Task-capable tools** say so in their definition (`task`): `compare_store_views`, `report_catalog_quality`,
`report_orders_at_risk`, `report_promotion_conflicts` and the reading tools of code extensions, which may read for up
to their time limit. Tools of manifest extensions and other tools answer in the request. For a declaring client every
call of these is a task, short ones included. Arguments that are refused are refused at once, with no task.

**No change runs as a task.** A write tool is never task-capable, whatever its definition says, and the context of a
task has no way to propose or send one. Approval (ADR-0023) happens as before, in a call that a person waits for.

**In memory only.** Records and results live in the process that took the call. Nothing a store answered is written to
the database or to disk, so there is no migration, no sealing and no export. The cost: a task ends with its process, and
with several `serve` processes on one database `tasks/get` and `tasks/cancel` find it only in the one that runs it.
Route one client to one process, or leave the setting off.

**Binding.** A task belongs to the person, the token (for an app, its device), the grant and the workspace, and to a
digest of what decides what it may read: the credential and its revision, the store address, the store view, the packs,
the pinned extensions, the customer-data switch and the store limit. Each `tasks/*` request signs in and resolves access
as any request does. Unknown, foreign, expired and out-of-scope ids get the same answer ("Task not found"). A task
whose owner asks and no longer has the same access is dropped, and does not come back if the access does. Ids are random
UUIDs. Over stdio there is one person and one process.

**Access during a run.** Every 2 seconds the access behind a running task is read again, by the record of its token, so
that the hourly end of an app's access token does not stop it. A revoked token, a disabled person or app, a removed
grant or any change of the digest stops the work, and no result is kept. If access cannot be read for 15 seconds, the
work stops. It is read once more before a result is kept.

**Limits** (constants): 3 running tasks for a person and 8 for a process; 20 unexpired tasks for a person and 100 for a
process; 5 minutes of work; 15 minutes from the start until the task and its result are gone; 1 MiB for a result, 8 MiB
for the results of a person and 32 MiB for all. A result over a size limit is replaced by an error. Polling hint 5
seconds. A cancelled task counts as running until its work has stopped. Over a limit on the number the call answers
`SAB_RATE_LIMITED` and nothing runs. Call budget, output caps, time limit of code extensions, query cache and the shared
limits of a credential apply as in a plain call.

**Cancel, time limit and shutdown** abort the signal of the call, which stops requests to the store and waits. Work that
does not end 2 seconds later is recorded without it. Shutdown aborts all tasks at once, because their results would be
lost with the process, and waits for their records inside the time `serve` already gives itself.

**A tool error** is a `completed` task whose result has `isError`. `failed` means the work did not finish.

**Accounting.** An audit row when a task starts (`tasks.create.<tool>`), the ordinary row of the call when its work ends,
and `tasks.cancel.<tool>` on a cancel. A quota (ADR-0028) is charged at the call and settled when the work ends, and
telemetry (ADR-0029) is recorded then. `tasks/*` requests are not tool calls: they count in the limits a minute for a
person and a device, so 3 tasks polled every 5 seconds use 36 of a device's 120.

## Differences from `mirakl-bridge`

- Records are not in the database. That design sealed results there so that any process could answer. Here a result,
  which can hold customer data, never leaves memory, and there is no lease and no `tasks.lost` row. A process that dies
  leaves the `tasks.create` row and no row for the end.
- The limits on all tasks and on bytes of results are new, because memory holds them.
- Any change of what the caller can reach drops a finished result, and stops running work too (there, only a removed
  grant or a revoked token stopped it).

## Consequences

- A client that declares the extension must follow the task. The SDK client does.
- A process that stops or dies loses its work. A quota reservation of a call that could not be settled stays (ADR-0028).
- The extension is announced in `server/discover` when the setting is on; tools are not marked, because the protocol has
  no such mark.
