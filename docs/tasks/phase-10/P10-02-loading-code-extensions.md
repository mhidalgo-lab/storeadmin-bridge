---
id: P10-02
title: Loading: listed at start-up on Node, compiled in on Workers
status: todo
priority: high
depends: [P10-01]
adr: [0024]
---

## Acceptance

- [ ] stdio and `serve`: files and package names, loaded once; a wrong one stops the start
- [ ] Workers: `cf:setup` compiles them in
- [ ] Team server: workspace, grant and write switches as for manifests; nobody can upload code
- [ ] Another declaration pauses the extension in a workspace until an admin accepts it
