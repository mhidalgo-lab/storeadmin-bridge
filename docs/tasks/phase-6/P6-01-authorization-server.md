---
id: P6-01
title: Authorization server, metadata, registration and consent
status: done
priority: high
depends: [P5-06]
adr: [0001, 0016, 0019, 0020]
---

## Acceptance

- [x] Metadata, authorize, token, revoke and register, with every refusal tested
- [x] Client documents fetched only for people who are signed in, through their own checked path
- [x] Refresh tokens change on every use; a replay ends the device; two at once do not
- [x] OAuth tokens at the MCP endpoint, with the same rules as personal tokens
- [x] Off by default, on Node and on the Worker
