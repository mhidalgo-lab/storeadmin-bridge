# ADR-0029: Self-monitoring with OpenTelemetry

- Status: accepted (2027-01-01)
- Date: 2027-01-01

## Context

Operators want to see tool calls, requests to stores, budget use and errors, and to alert on them. The server sends nothing except
to stores, Adobe's sign-in address, identity providers and the documents of OAuth clients. Telemetry is a new way out, and what a
call handles (store text, ids, customers, keys) must not take it. The design is a port of the one of `mirakl-bridge` (ADR-0001).

## Decision

**Off unless `SAB_OTEL=true`.** Settings: `SAB_OTEL`, `SAB_OTEL_ENDPOINT`, `SAB_OTEL_HEADERS`, `SAB_OTEL_SIGNALS`,
`SAB_OTEL_TIMEOUT_MS`, `SAB_OTEL_INTERVAL_MS` (not on Workers), `SAB_OTEL_SERVICE_NAME`, on stdio, `serve` and the Worker. The
standard `OTEL_*` variables are not read: an `OTEL_EXPORTER_OTLP_HEADERS` in the environment holds another system's key, which
would go to our endpoint.

**Our own exporter, not the OpenTelemetry SDK.** We need one tree of spans, three histograms, a counter and one log record, as
OTLP/HTTP JSON over `fetch`. The SDK brings several packages for each signal, is built around providers and timers that live with
the process (which does not fit an export for each request on Workers, or AGENTS.md rule 4), and would add weight to every host.
The cost: no gRPC, no protobuf, and we follow the encoding ourselves.

**Core records, one exporter encodes.** The server takes an optional observer and gives it one record for each tool call; each
outbound request of the call is reported to its `ToolContext`. The record types have no field for a value, URL, id or text. The
exporter (`packages/core/src/telemetry/`) is the only encoder, so it is the list of what may leave
([guide](../guide/observability.md)).

**Names of extensions are not sent.** The name of a tool or pack of an extension is text that an owner installed and could name a
private project. Every such tool and pack is `extension`; built-in ones keep their names. The list of extensions is not bounded by
us, so this also bounds the number of series. A request is described by a fixed kind, never by its operation or path.

**No workspace, user or connection id**, not even a pseudonym: it would single out a team for whoever reads the telemetry, and the
audit log already answers "who".

**A new outbound path** (amends AGENTS.md rule 7): `POST` to the configured endpoint only, `https` (plain `http` to loopback only),
no redirects, a time limit, bounded queues and sizes, the answer not read, no retries. A failed export is dropped and counted. A
call never waits for an export and never fails because of one. The endpoint is the operator's setting, so a private address is
allowed.

**Each host.** stdio and `serve` keep one exporter and send on a timer and once more on the way out (cumulative). The Worker makes
an exporter for each call and gives its export to `waitUntil` (delta); the isolate keeps only counters.

**Worker limits (amends ADR-0018).** Each signal is at most one subrequest. Telemetry takes only from `spareSubrequests` of the
plan (`plans.ts`): what the heaviest call and write cannot reach, 2 on Free. So it never lowers the call budget or hides a tool.
`optionalShares` serves telemetry first, in the order traces, metrics, logs, and gives `left` to other work that may be left out.
On Free with all three signals, no log records are sent, and the Worker says so when it starts. The spare includes the reserve of
ADR-0018: an export comes after everything the call needs, so what fails for want of it is the export. The CPU time of encoding is
not measured on a deployed Worker.

**Secrets.** `SAB_OTEL_HEADERS` is held as `Secret`, redacted by name, and a secret of the Worker: `pnpm cf:setup` takes it from
its environment and refuses it among `vars`.

## Consequences

Requests refused before a tool runs are not counted. Delta points of concurrent Worker requests can be dropped as out of order when
turned into cumulative ones. MCP Tasks (later) must record a task once, when its work ends.
