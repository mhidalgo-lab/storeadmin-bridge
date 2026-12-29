---
id: P1-02
title: REST and GraphQL operations and client
status: todo
priority: high
depends: [P1-01]
adr: [0004]
---

## Acceptance

- [ ] Typed REST GET operations and fixed GraphQL queries; undeclared parameters refused
- [ ] Search criteria built from declared fields and conditions; page size and `fields` always sent
- [ ] Budgets, retries, concurrency limit and response caps
- [ ] A list page that fails because of one bad record says so, and is not taken for an empty list
- [ ] GraphQL that is closed or needs its own token gives a clear error, and never stops the REST tools
- [ ] GraphQL errors in a 200 answer become tool errors
- [ ] A fake store with invented data used by every tool test
