---
id: P10-05
title: Telemetry, quotas, long-running tasks
status: doing
priority: low
depends: [P3-10]
adr: [0028, 0029, 0030]
---

## Acceptance

- [x] Telemetry off by default, with no value, id, address or text in it
- [x] Quotas a day and a month for each grant, checked in one statement
- [ ] MCP Tasks, experimental and off by default, on stdio and `serve`

## Notes

- Quotas: ADR-0028. Telemetry: ADR-0029. Both are ports from `mirakl-bridge`.
- Left for MCP Tasks: the route in `mcp.ts` calls `endOfCall` when a call ends; a task has to call it, and record its
  telemetry, when its work ends.
- Not checked on a deployed Worker: the CPU time of an export, and real subrequest counts. Not tried against a real collector.
