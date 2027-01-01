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
minor release. With it off, or for a client that does not declare the extension, everything is as before. The extension
is announced to clients of 2026-07-28 only: a 2025 client could not use it. The SDK's own way to say that
(`markModernOnlyExtension`) is not exported, so each host builds the server of a 2025 request without it.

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
the pinned extensions, each with whether this server runs it or why not (paused, not deployed, names taken, unreadable),
the customer-data switch and the store limit. So a code extension (ADR-0024) that is paused, accepted with another
declaration, switched off or changed by a deployment stops running tasks and drops results, those of other tools included.
A deployment itself restarts the process, and its tasks end with it. Each `tasks/*` request signs in and resolves access
as any request does. Unknown, foreign, expired and out-of-scope ids get the same answer ("Task not found"). A task
whose owner asks and no longer has the same access is dropped, and does not come back if the access does. Ids are random
UUIDs. Over stdio there is one person and one process.

**What is kept.** After its work ends a task holds its owner, the digest, its times and its result, and to read the access
again the ids of the token and grant, the workspace name and the caller key. Nothing of the request: no body, context or
opened credential.

**Access during a run.** Every 2 seconds the access behind a running task is read again, by the record of its token, so
that the hourly end of an app's access token does not stop it. A revoked token, a disabled person or app, a removed
grant or any change of the digest stops the work, and no result is kept. If access cannot be read for 15 seconds, the
work stops. It is read once more before a result is kept, up to 4 times half a second apart when the read fails. If all
fail, the result is not kept, and the task says that the access could not be checked, not that it ended.

**Access after a run.** Every 15 seconds the access behind finished tasks is read, once for each owner, and the tasks of
one that lost it are dropped. So a person who is disabled and enabled again, or whose grant changes and changes back,
does not find the old results. A change that is undone within those 15 seconds, with no request in between, is not seen.
A read that fails drops nothing: giving a result always takes a request whose access was just checked.

**Limits** (constants): 3 running tasks for a person, 6 for a workspace and 8 for a process; 20 unexpired tasks for a
person and 100 for a process; 5 minutes of work; 15 minutes from the start until the task and its result are gone; 1 MiB
for a result, 8 MiB for the results of a person and 32 MiB for all. Polling hint 5 seconds. A result over 1 MiB is
replaced by an error. A cancelled task counts as running until its work has stopped. Call budget, output caps, time limit
of code extensions, query cache and the shared limits of a credential apply as in a plain call.

**Finished tasks make room, running ones never.** When a number or size limit of kept tasks is full, the oldest finished
task is dropped: of the same person for the limits of a person, across their tokens, and of whoever holds the most for
the limits of the process. So nobody is refused because of finished tasks. A dropped task answers like an expired one.

**No free slot, no task.** When a running limit is reached, the call is answered in the request, as it is without tasks:
the server decides whether a call becomes a task, and a client that declares the extension takes either answer. Such a
call has the limits of a plain call, the time of one request on `serve` included. Only a server that is closing refuses.

**Cancel, time limit and shutdown** abort the signal of the call, which stops requests to the store and waits. Work that
does not end 2 seconds later is recorded without it. Shutdown aborts all tasks at once, because their results would be
lost with the process, and waits for their records inside the time `serve` already gives itself.

**What is recorded for stopped work.** The abort carries its reason, and the audit log, telemetry and log record it. Three
error codes are added: `SAB_CALL_CANCELLED` (the client cancelled the task, or went away), `SAB_CALL_STOPPED` (this server
stopped the call: shutdown, or access it could not check) and `SAB_ACCESS_ENDED`. A time limit stays
`SAB_UPSTREAM_TIMEOUT`. A plain call whose client goes away on `serve` is recorded as `SAB_CALL_CANCELLED` too, which also
covers a connection that `serve` closes as it stops. Nobody receives that answer, so no caller sees another text. A write
keeps its own code: a client that goes away while an approved change is sent leaves `SAB_WRITE_OUTCOME_UNKNOWN`.

**A tool error** is a `completed` task whose result has `isError`. `failed` means the work did not finish.

**Accounting.** An audit row when a task starts (`tasks.create.<tool>`), the ordinary row of the call when its work ends,
and `tasks.cancel.<tool>` on a cancel. A quota (ADR-0028) is charged at the call and settled when the work ends, and
telemetry (ADR-0029) is recorded then. `tasks/*` requests are not tool calls: they count in the limits a minute for a
person and a device, so 3 tasks polled every 5 seconds use 36 of a device's 120.

## Differences from `mirakl-bridge`

- Records are not in the database. That design sealed results there so that any process could answer. Here a result,
  which can hold customer data, never leaves memory, and there is no lease and no `tasks.lost` row. A process that dies
  leaves the `tasks.create` row and no row for the end.
- The limits on all tasks, on a workspace and on bytes of results are new, because memory holds them. Finished tasks
  make room, and a full running limit gives a plain call, not a refusal.
- Finished results are checked again on a timer.
- Any change of what the caller can reach drops a finished result, and stops running work too (there, only a removed
  grant or a revoked token stopped it).

## Consequences

- A client that declares the extension must follow the task. The SDK client does.
- A process that stops or dies loses its work. A quota reservation of a call that could not be settled stays (ADR-0028).
- The extension is announced in `server/discover` when the setting is on; tools are not marked, because the protocol has
  no such mark.
