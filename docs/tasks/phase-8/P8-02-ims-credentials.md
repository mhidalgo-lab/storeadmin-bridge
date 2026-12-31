---
id: P8-02
title: IMS credentials, with completed tokens cached
status: done
priority: medium
depends: [P8-01]
adr: [0022]
---

## Acceptance

- [x] Server-to-server credentials in the environment and in the file with connections
- [x] A token is kept until shortly before it ends; only complete ones are shared, also on Workers
- [x] A refused secret is not sent again; one 401 of the store gets one new token at most
- [x] No message, log or answer holds the secret, the token or what Adobe said
- [x] The same credential in shared workspaces of the team server: API, command line, panel
