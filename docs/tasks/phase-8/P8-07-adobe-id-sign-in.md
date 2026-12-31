---
id: P8-07
title: Members sign in with their Adobe ID
status: todo
priority: medium
depends: [P8-02, P8-03]
adr: [0022]
---

## Acceptance

- [ ] An owner adds the OAuth Web App of a store; it can sign in for nobody by itself
- [ ] A member of a personal workspace signs in at Adobe and comes back; only they can use the token
- [ ] State bound to the session, person, workspace and store; a code is exchanged once
- [ ] When the token ends, tools answer `SAB_SIGN_IN_REQUIRED` with the address where to sign in
