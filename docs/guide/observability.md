# Self-monitoring with OpenTelemetry

The server can send traces, metrics and logs about itself to an OTLP/HTTP collector of yours. It is **off by default**: nothing is
sent unless you set `SAB_OTEL=true` ([ADR-0029](../adr/0029-self-monitoring-opentelemetry.md)). It works over stdio, with `serve`
and on the Cloudflare Worker.

## Setup

| Setting | Default | What |
|---|---|---|
| `SAB_OTEL` | `false` | The switch. Without it the other `SAB_OTEL_*` settings are ignored |
| `SAB_OTEL_ENDPOINT` | none, required | Base address of the OTLP/HTTP receiver. `/v1/traces`, `/v1/metrics` and `/v1/logs` are added. `https` only; plain `http` only to `127.0.0.1`, `localhost` or `[::1]`. No credentials, query or fragment |
| `SAB_OTEL_HEADERS` | none | `name=value,name2=value2`, values percent-encoded (`Authorization=Bearer%20abc`). A secret |
| `SAB_OTEL_SIGNALS` | `traces,metrics,logs` | Which signals to send |
| `SAB_OTEL_TIMEOUT_MS` | 5000, 100 to 10000 | Time limit of one export |
| `SAB_OTEL_INTERVAL_MS` | 10000, 1000 to 300000 | How often stdio and `serve` send. Not a Worker setting |
| `SAB_OTEL_SERVICE_NAME` | `storeadmin-bridge` | `service.name` |

The standard `OTEL_EXPORTER_OTLP_*` and `OTEL_SERVICE_NAME` variables are **not** read.

- **stdio:** set the variables in the `env` block of your MCP client. Nothing extra goes to stdout. What is waiting is sent when the
  client closes the server; a client that kills the process loses it.
- **serve:** set them in the server's environment. The last records are sent when it stops.
- **Worker:** set `SAB_OTEL` and `SAB_OTEL_ENDPOINT` in `vars`. The headers are a secret: run `pnpm cf:setup` with
  `SAB_OTEL_HEADERS` in its environment, or `wrangler secret put SAB_OTEL_HEADERS`. After a call, the Worker sends at most one
  request for each signal. They count as subrequests: the Free plan has room for two, so with all three signals it sends traces and
  metrics and no log records, and nothing is left for the query cache between isolates. Sending also uses CPU time, which has not been measured on a Free Worker: if you hit the limit, send
  fewer signals.

The receiver must accept `application/json` (not gRPC or protobuf). The `otlp` receiver of the OpenTelemetry Collector does.

## What is exported

Only what is listed here. Never argument values, ids of records or people, e-mail addresses, workspaces, tokens, store addresses,
URLs, error messages or any text from a store. Tools and packs of extensions are all named `extension`.

**Resource:** `service.name`, `service.version`, `storeadmin_bridge.host` (`stdio`, `serve`, `worker`) and `service.instance.id`
(random for each process; not on the Worker).

**Traces**, one for each tool call:

| Span | Attributes |
|---|---|
| `tools/call <tool>` | `mcp.method.name`, `gen_ai.tool.name`, `gen_ai.operation.name`, `storeadmin_bridge.tool.pack`, `storeadmin_bridge.outcome` (`ok`, `error`, `input_required`), `error.type` (a `SAB_*` code), `storeadmin_bridge.budget.used`, `storeadmin_bridge.budget.limit`, `storeadmin_bridge.upstream.requests` |
| `store <kind>` (child, one for each request) | `storeadmin_bridge.request.kind` (`rest`, `graphql`, `schema`, `version`, `write`, `sign-in`), `http.request.method`, `storeadmin_bridge.http.status_class` (`2xx` to `5xx`, `none`), `error.type` (the status class) |

A child span ends when the response headers arrive. Trace context that a client sends is not used.

**Metrics** (histograms unless said):

| Name | Unit | Attributes |
|---|---|---|
| `mcp.server.operation.duration` | s | method, tool, pack, outcome, `error.type` |
| `storeadmin_bridge.upstream.request.duration` | s | kind, method, status class |
| `storeadmin_bridge.budget.utilization` | 1 | `gen_ai.tool.name` |
| `storeadmin_bridge.telemetry.dropped` (sum) | items | none |

Temporality is cumulative from stdio and `serve`, delta from the Worker.

**Logs:** one record for each failed call: `tool call failed`, `WARN` (`ERROR` for a fault of this server), the attributes of the
tool span, `storeadmin_bridge.error.fault` (`caller`, `upstream`, `server`) and the trace and span ids. The server's own log is not
sent.

Not covered: requests refused before a tool runs (sign-in, rate limits, quotas, unknown tools), prompts, the panel, the admin API
and scheduled jobs. The audit log covers those.

## When the collector is slow or away

No call waits for an export or fails because of one. Queues are bounded, one request is at most 512 KiB, redirects are not
followed, and a failed export is **dropped, not retried**. One warning is logged for each failing streak, and
`storeadmin_bridge.telemetry.dropped` counts what was lost (on the Worker, for each isolate). Cumulative metrics lose nothing: the
next export carries the totals.

A collector reached over a network, a Compose service such as `http://otel-collector:4318` included, needs `https`, or a sidecar
that shares the server's loopback.

## Collector and alerts

A small collector for metrics:

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 127.0.0.1:4318
processors:
  delta_to_cumulative: {} # only needed for the Worker
exporters:
  prometheus:
    endpoint: 0.0.0.0:9464
service:
  pipelines:
    metrics:
      receivers: [otlp]
      processors: [delta_to_cumulative]
      exporters: [prometheus]
```

For a collector reached over a network, give the receiver TLS and authentication.

Alerts for Prometheus, with its usual translation of names:

```yaml
groups:
  - name: storeadmin-bridge
    rules:
      - alert: StoreAdminToolErrors
        # More than 10% of calls fail for a reason that is not the caller's.
        expr: |
          sum(rate(mcp_server_operation_duration_seconds_count{job="storeadmin-bridge",error_type=~"SAB_UPSTREAM_.*|SAB_INTERNAL|SAB_WRITE_OUTCOME_UNKNOWN"}[10m]))
            / sum(rate(mcp_server_operation_duration_seconds_count{job="storeadmin-bridge"}[10m])) > 0.1
        for: 10m
      - alert: StoreAdminCredentialsRefused
        expr: sum(increase(mcp_server_operation_duration_seconds_count{job="storeadmin-bridge",error_type=~"SAB_UPSTREAM_AUTH|SAB_UPSTREAM_FORBIDDEN"}[15m])) > 0
      - alert: StoreAdminTelemetryDropped
        expr: sum(increase(storeadmin_bridge_telemetry_dropped_total{job="storeadmin-bridge"}[15m])) > 0
```

`increase()` needs an earlier sample, so the first events of a new series are not counted. Worker metrics are approximate:
concurrent requests send delta points of the same series, and the conversion drops those that arrive out of order.
