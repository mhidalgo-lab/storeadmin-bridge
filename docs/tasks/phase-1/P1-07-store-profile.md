---
id: P1-07
title: Store profile and available tools
status: done
priority: high
depends: [P1-02]
adr: [0013, 0003]
---

## Acceptance

- [x] Profile from version, modules and schema; each source may fail alone
- [x] A tool is offered only when the store has its paths; an unknown profile offers built-in tools
- [x] Refresh on age, on "no such route" and on request, with limits; the schema is read only when needed
- [x] stdio clients are told when the tool list changed
- [x] `whoami` shows product, version, edition, last look, changes and why a tool is missing
- [x] Useful without a schema and without a version: one custom module can break both (RESEARCH.md)
- [x] The profile says whether GraphQL is open to this credential
- [x] Tests: upgrade adds a path, module removed, permission removed, schema blocked
