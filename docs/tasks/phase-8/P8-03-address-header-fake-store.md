---
id: P8-03
title: Address, Store header, fake SaaS store for tests
status: done
priority: medium
depends: [P8-02]
adr: [0022]
---

## Acceptance

- [x] The address decides the platform; an Adobe token cannot be sent anywhere else
- [x] Store view in the `Store` header, never in the path
- [x] A fake store that answers as the documentation says and refuses `/rest`, missing headers and wrong tokens
- [x] Every built-in tool that SaaS has runs against it
