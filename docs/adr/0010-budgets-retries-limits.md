# ADR-0010: Budgets, retries and limits

- Status: accepted (inherited from mirakl-bridge, ADR-0009)
- Date: 2026-12-29

## Decision

- Per-call request budget (`SAB_CALL_BUDGET`, default 20, hard maximum 100); every attempt and token request spends
  it; tools whose declared cost exceeds it are hidden.
- Retries only for 429, 502, 503, 504 and network errors, at most 3 attempts with full-jitter backoff; `Retry-After`
  honoured up to 10 s.
- Per-credential concurrency (`SAB_CONCURRENCY`, default 3, maximum 25) so that one server does not load a store.
- Request timeout, response byte cap, page sizes (at most 100) and output caps, all named by unit.

## Consequences

A model cannot make one call fan out unboundedly; long waits are reported instead of hidden.
