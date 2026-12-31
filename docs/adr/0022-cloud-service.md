# ADR-0022: Adobe Commerce as a Cloud Service

- Status: accepted (2026-12-31)
- Date: 2026-12-31

## Context

Adobe Commerce as a Cloud Service ("SaaS") has the same REST services behind another address and another sign-in. There is no
tenant to test on, so all of this comes from Adobe's documentation, read on 2026-12-31 (RESEARCH.md). It ships as
**experimental** until P8-06 checks it on a real one. The owner decided on 2026-12-31 that it covers the command line and the
team server, and members who sign in with their own Adobe ID.

## Decision

### The address decides the platform

A store at `https://<server>.api.commerce.adobe.com/<tenant id>` is `saas`; any other address is `self-managed`. Nothing else
says so: `SAB_PLATFORM` may repeat it, and a value that disagrees stops the start. So an Adobe token can only go to a host of
Adobe, and the team server needs no new column for stores.

| | self-managed | saas |
|---|---|---|
| REST | `<address>/rest/<store view>/V1/...` | `<address>/V1/...` with the header `Store: <store view>` |
| Sign-in | integration, bearer token, admin user | Adobe IMS only |
| Headers | `Authorization` | also `x-api-key` (client id) and `x-gw-ims-org-id` |

Without a store view no `Store` header is sent, as in Adobe's own example.

### Two ways to sign in

- **Server to server** (`ims`): client id, client secret and organization id of an OAuth Server-to-Server credential. For the
  command line and for shared workspaces. The server gets a token itself and asks for a new one when it ends.
- **Adobe ID** (`ims-login`): for personal workspaces of the team server. An owner adds the client id, client secret and
  organization id of an OAuth Web App to the store, once (`ims-app`). Each member then signs in at Adobe and comes back to
  `<SAB_PUBLIC_URL>/account/adobe/callback`. The token belongs to that member alone, like the login of an admin user (ADR-0019).

**No refresh token.** Adobe gives one only for the scope `offline_access`, which is not among the scopes documented for Commerce.
We ask for exactly those. A member signs in again when the token ends, after 24 hours by default. A refresh token that comes
unasked is dropped.

**The way back from Adobe.** The state is a random value in a sealed cookie that names the person, the workspace and the store,
ends after ten minutes and is bound to the session. The callback needs the same session, checks the grant again, and
exchanges the code once. The request follows Adobe's documentation for a Web App credential, which uses the client secret and
no PKCE. Adobe takes only `https` redirect addresses, so a server on `http` says that this sign-in cannot be used.

**Tokens** of the server-to-server kind are kept in memory only, and only once they are complete, so that no request waits
for another on Workers. The end comes from `expires_in`, because an Adobe token does not hold it in the usual form. A
refused client secret is not sent again until it is replaced, as with passwords. Any other problem of the project is not tried
again for a minute.

### A third way out of the server

Hard rule 7 gets one more path: `packages/core/src/commerce/ims.ts` sends to `https://ims-na1.adobelogin.com/ims/token/v3`, a
fixed address, without redirects, with a time limit and a cap on the answer. No setting changes the host. Nothing that Adobe
says about a failure is shown or logged.

### What a platform offers

- An operation says on which platforms it exists; both, unless it says otherwise. A tool whose operations are missing on the
  platform is not offered, and an operation is refused before anything is sent.
- **All built-in tools work on both by Adobe's reference, except the pack `content`**: SaaS has no REST for CMS pages and blocks.
- **`diagnose_product` does not compare with the storefront there.** The query `products` has the same name but another form, and
  depends on headers whose values we cannot check. The check says "unknown" rather than something wrong.
- **An extension names its platforms** with the new optional key `platforms`. Without it: `self-managed` only, because a PHP module
  cannot be installed on SaaS.
- The version page and the REST schema are not documented for SaaS and are not asked for. The profile has the list of modules.
- Paths under `/V1/oauth2ac`, `/V1/system/config`, `/V1/webhooks`, `/V1/eventing` and `/V1/oope_...` join those that no operation may
  name: they manage access, or can hold keys of other systems.

### Team server

`credentials.auth_kind` gains `ims` and `ims-app`, `personal_credentials.auth_kind` gains `ims-login`. All three values are sealed
together; the hint shows the end of the client id. Migration 4 rebuilds both tables, because SQLite cannot change a CHECK. A
store has at most one `ims-app`. It never signs in for a workspace: the API, the database and the resolver each refuse that. A kind that does not fit the platform of the store is refused.

## Consequences

- The names `SAB_IMS_CLIENT_ID`, `SAB_IMS_CLIENT_SECRET` and `SAB_IMS_ORG_ID` are new, and `ims` in the file with connections.
- A call may cost one more request, to sign in. It is counted, as for admin users.
- An extension with `platforms` is refused by servers before this version (ADR-0014).
- Members on SaaS sign in once a day.
- What the documentation leaves open is listed in P8-06.

## Alternatives

- **Asking for `offline_access` anyway.** Signing in once in two weeks, but Adobe says that not every API allows it, and then nobody could sign in.
- **A list of all SaaS endpoints in the package.** It would go out of date without notice. A missing endpoint becomes a clear error in the call.
- **The Adobe app in the environment of the server.** Simpler, but a server for several clients needs one for each Adobe organization.
