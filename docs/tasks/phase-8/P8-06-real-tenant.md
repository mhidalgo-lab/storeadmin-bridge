---
id: P8-06
title: Verification on a real tenant
status: blocked
priority: medium
depends: [P8-05]
adr: [0022]
---

Blocked until there is access to a tenant. Then remove "experimental", or correct what is wrong.

## To verify

- [ ] Server-to-server token: scopes accepted, `expires_in` in seconds, which status a wrong secret gives
- [ ] What a request without the `Store` header reads, and what an unknown store view answers
- [ ] The form of errors: wrong token, missing permission, wrong organization, unknown path
- [ ] `GET /V1/modules` works for any role, so that it can prove a credential
- [ ] Whether `/magento_version` and the REST schema exist
- [ ] Paths that Adobe lists with a slash at the end (`/V1/company/`, `/V1/companyCredits/`, `/V1/sharedCatalog/`) also work without it
- [ ] Every built-in tool, with only the permissions of the guide
- [ ] Sign-in with an Adobe ID: redirect address, lifetime, and that a member sees what their role allows
- [ ] The storefront: which headers `products(skus:)` needs, so that `diagnose_product` can compare
- [ ] Rate limits and the size of answers
