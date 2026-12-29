---
id: P1-01
title: Connections and authentication
status: done
priority: high
depends: [P0-02, P0-04]
adr: [0004]
---

## Acceptance

- [x] Named connections: URL, platform, credential, default store view, packs, customer-data switch
- [x] Integration (OAuth 1.0a or bearer) and admin user; secrets only as environment references; unknown `SAB_*` names fail start-up
- [x] Admin user: automatic sign-in with two-factor off; `login` command asking for the code with it on; an expired
  token gives a clear "sign in again" error; a refused login is never retried
- [x] Token expiry read from the token; a 401 is told apart as expired, no longer valid, or missing permission
- [x] Requests go only to the configured store; redirects are reported, not followed
- [x] `saas` is a known platform that answers "not supported yet"
