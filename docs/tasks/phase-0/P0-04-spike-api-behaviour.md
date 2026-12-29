---
id: P0-04
title: Spike: authentication and API behaviour
status: doing
priority: high
depends: [P0-01]
adr: [0004]
---

Read-only, run locally. Print statuses, sizes, header names and field presence only, never store data.

## Acceptance

- [ ] OAuth 1.0a signing with Web Crypto works on Node and workerd, including bracketed search parameters
- [x] Bearer integration token: accepted and refused cases recorded
- [x] Admin user: login with two-factor off, refusal and Google code login with it on, expiry, second token for one user
- [ ] 401, 403 and 404 shapes, with and without a CDN in front
- [x] `fields` on lists, nested objects and extension attributes
- [ ] Page size limits, and response times for orders and products
- [ ] What GraphQL answers for an integration, a guest and a customer group
- [ ] Whether an integration can be limited to a website
- [ ] RESEARCH.md updated: every to-verify line confirmed, corrected or left open with the reason
