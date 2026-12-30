---
id: P5-01
title: Sign-in, sessions, roles and the panel
status: done
priority: high
depends: [P3-10]
adr: [0001, 0016, 0019]
---

## Acceptance

- [x] Google, GitHub, Cloudflare Access and OpenID Connect, tested against a fake provider with every refusal
- [x] Sessions, recent sign-in, CSRF, limits; one answer for every refused sign-in
- [x] Panel frame, sign-in pages, people, tokens, stores, credentials, audit log
- [x] A form runs the route of the admin API it stands for
- [x] On Node and on the Worker
