---
id: P3-01
title: Port storage, sealing, tokens and the HTTP app
status: done
priority: high
depends: [P2-09]
adr: [0001, 0016]
---

## Acceptance

- [x] Records, schema and queries over a small SQL driver, with a contract test suite
- [x] `node:sqlite` driver: WAL, one writer, file mode 0600
- [x] Sealing with a versioned master key, and rotation
- [x] Device and admin tokens, stored as hashes
- [x] Hono app: MCP endpoint per workspace, health, one 401 for every refusal
- [x] `storeadmin-bridge serve` on Node
