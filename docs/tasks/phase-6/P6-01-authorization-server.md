---
id: P6-01
title: Authorization server, metadata, registration and consent
status: doing
priority: high
depends: [P5-06]
adr: [0001, 0016, 0019, 0020]
---

## Acceptance

- [ ] Metadata, authorize, token, revoke and register, with every refusal tested
- [ ] Client documents fetched only for people who are signed in, through their own checked path
- [ ] Refresh tokens change on every use; a replay ends the device; two at once do not
- [ ] OAuth tokens at the MCP endpoint, with the same rules as personal tokens
- [ ] Off by default, on Node and on the Worker
