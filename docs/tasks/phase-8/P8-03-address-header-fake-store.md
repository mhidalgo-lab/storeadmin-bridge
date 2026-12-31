---
id: P8-03
title: Address, Store header, fake SaaS store for tests
status: doing
priority: medium
depends: [P8-02]
adr: [0022]
---

## Acceptance

- [ ] The address decides the platform; an Adobe token cannot be sent anywhere else
- [ ] Store view in the `Store` header, never in the path
- [ ] A fake store that answers as the documentation says and refuses `/rest`, missing headers and wrong tokens
- [ ] Every built-in tool that SaaS has runs against it
