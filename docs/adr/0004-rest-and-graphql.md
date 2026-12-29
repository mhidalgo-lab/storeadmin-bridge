# ADR-0004: REST for administration, GraphQL for what a shopper sees

- Status: accepted (2026-12-29)
- Date: 2026-12-29

## Decision

- **REST** is the source for orders, catalogue data, stock, rules and configuration.
- **GraphQL** answers "what does a customer see in this store view": final price, visibility, availability. Comparing
  the two is the base of `diagnose_product`.
- Both are typed operations defined in code or in a checked manifest. No tool accepts a path or a GraphQL document.
- Every REST list sends a page size and a `fields` selection, because the platform's default is to return everything.
- A connection has a `platform`: `self-managed` (on-premises and Commerce Cloud) or `saas`. Only the URL builder and
  the credential code know the difference. SaaS ships in phase 8.
- Three credential kinds, described below: integration with OAuth 1.0a, integration bearer token, admin user.
- Store scope is explicit: every tool takes an optional `store_view`, and answers name the scope they were read in.
- Orders are the exception: the platform does not narrow them to the store view of the address, so `store_view` filters
  them there, and without it the answer covers and says "all store views".
- GraphQL is sent without the credential: a store treats an integration as a guest there anyway, and a guest is what
  we want to see.
- Built-in operations are written in the format of extensions (ADR-0014), so both follow the same rules and use the same
  client.
- Customer personal data is hidden unless the connection allows it.

## Credentials

| Kind | Best for | Notes |
|---|---|---|
| Integration, OAuth 1.0a | Shared team connections (recommended) | Does not expire; permissions chosen per integration |
| Integration, bearer token | Stores that allow it | Off by default in the platform |
| Admin user | Local and staging stores; a person's own access | Has that user's role; the token lasts 1 hour by default (measured; Adobe's documentation says 4) |

Admin user logins:

- **Two-factor off** (typical of local stores, and of staging where it was disabled): the server signs in with the
  stored user name and password and signs in again when the token expires.
- **Two-factor on**: the plain token endpoint refuses. A person signs in with `storeadmin-bridge login`, or in the panel,
  and types the one-time code. Google Authenticator first; other providers by demand. The server keeps the token, not
  the code. When it expires, tools answer "sign in again" with the command or link.
- We do not store the two-factor secret to generate codes, because that would cancel the second factor.
- One sign-in at a time per user, and a refused login is never retried, so the account is not locked. After a few wrong
  passwords the store refuses the right one too, with the same message.
- An expired token and a missing permission give the same 401. The server reads the expiry from the token itself and
  asks for a new sign-in before using it late. For any other 401 it calls `GET /V1/modules`, which every admin
  permission allows: refused there means the login is no longer valid, else a permission is missing.
- `login` saves the token in a file of the user's own account (mode 0600), tied to the address and the user name.
- Adobe Commerce can answer "The nonce is already being used" for a wrong integration credential and for a fault of the
  store alike. So for that message the server tries once more with a new signature, then calls `GET /V1/modules`:
  accepted there means the store failed on this request, else the credential is wrong.
- On a team server, admin users belong in personal workspaces: each member uses their own. For a shared connection the
  panel recommends an integration.
- User names, passwords and codes are never tool arguments.

## Consequences

Some answers need two calls and declare that cost. If the P0-04 spike contradicts an assumption, this ADR changes
before phase 1.
