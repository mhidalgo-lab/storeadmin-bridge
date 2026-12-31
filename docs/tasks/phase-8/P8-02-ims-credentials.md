---
id: P8-02
title: IMS credentials, with completed tokens cached
status: doing
priority: medium
depends: [P8-01]
adr: [0022]
---

## Acceptance

- [ ] Server-to-server credentials in the environment and in the file with connections
- [ ] A token is kept until shortly before it ends; only complete ones are shared, also on Workers
- [ ] A refused secret is not sent again; one 401 of the store gets one new token at most
- [ ] No message, log or answer holds the secret, the token or what Adobe said
- [ ] The same credential in shared workspaces of the team server: API, command line, panel
