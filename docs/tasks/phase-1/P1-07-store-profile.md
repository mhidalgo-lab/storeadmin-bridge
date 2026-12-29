---
id: P1-07
title: Store profile and available tools
status: todo
priority: high
depends: [P1-02]
adr: [0013, 0003]
---

## Acceptance

- [ ] Profile from version, modules and schema; each source may fail alone
- [ ] A tool is offered only when the store has its paths; an unknown profile offers built-in tools
- [ ] Refresh on age, on "no such route" and on request, with limits; the schema is read only when needed
- [ ] stdio clients are told when the tool list changed
- [ ] `whoami` shows product, version, edition, last look, changes and why a tool is missing
- [ ] Useful without a schema and without a version: one custom module can break both (RESEARCH.md)
- [ ] The profile says whether GraphQL is open to this credential
- [ ] Tests: upgrade adds a path, module removed, permission removed, schema blocked
