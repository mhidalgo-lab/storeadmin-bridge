---
id: P9-01
title: ADR: which writes exist, and port of the write pipeline
status: doing
priority: high
depends: [P6-03]
adr: [0023]
---

## Acceptance

- [x] ADR-0023 names every operation, switch, limit and error code; the owner decided the open questions
- [x] A write tool can only plan. One place sends, once, with a right that only an approval gives
- [x] An approval is bound to the caller, the exact request and all that was shown
- [x] The outcome is `ok`, `error` or `unknown`, and `unknown` is never repeated
- [x] stdio: approval in the client, with a limit a day
- [ ] Team server: approval on the panel, switches at every level, audit, limits
