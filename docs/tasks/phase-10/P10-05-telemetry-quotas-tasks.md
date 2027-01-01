---
id: P10-05
title: Telemetry, quotas, long-running tasks
status: done
priority: low
depends: [P3-10]
adr: [0028, 0029, 0030]
---

## Acceptance

- [x] Telemetry off by default, with no value, id, address or text in it
- [x] Quotas a day and a month for each grant, checked in one statement
- [x] MCP Tasks, experimental and off by default, on stdio and `serve`

## Notes

- Quotas: ADR-0028. Telemetry: ADR-0029. Both are ports from `mirakl-bridge`.
- MCP Tasks: ADR-0030. Records and results are in memory, so no migration. Not tried with a client other than the SDK's,
  nor against a real store.
- Not checked on a deployed Worker: the CPU time of an export, and real subrequest counts. Not tried against a real collector.
