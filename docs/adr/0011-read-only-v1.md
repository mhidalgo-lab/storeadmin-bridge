# ADR-0011: Read-only v1; writes as an opt-in later phase

- Status: accepted (inherited from mirakl-bridge, ADR-0010); writes since phase 9: ADR-0023
- Date: 2026-12-29

## Decision

The server only reads: REST calls are GET, GraphQL documents are queries, and the one POST to REST is the request for an
admin token. The registry refuses every tool kind but `read`. Writes come in phase 9 behind an approval pipeline: preview, diff,
explicit human approval in the client or the team UI, and an audit log.

## Consequences

The server cannot change a store, whatever its credential allows. The credential should still have only the permissions
it needs. People make changes in the store's admin for now.
