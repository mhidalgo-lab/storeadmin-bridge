# ADR-0019: Sign-in, admin panel and personal store logins

- Status: accepted (2026-12-30)
- Date: 2026-12-30

## Context

Until now people are known only by tokens. Phase 5 lets them sign in with an identity provider and use a panel: owners and
admins manage the server, members connect their clients and, where a workspace asks for it, add their own store login. It is a
port of the panel of `mirakl-bridge` (ADR-0001), with what its own reviews changed. The owner decided on 2026-12-30: who may
sign in, that own logins are a mode of a workspace, and that a password is never kept.

## Decision

### Sign-in

**Providers**: Google, GitHub, Cloudflare Access and one OpenID Connect provider. Only the operator configures them, in the
environment. Without one there is no panel and everything else works as before.

| Variable | Meaning |
|---|---|
| `SAB_GOOGLE_CLIENT_ID`, `SAB_GOOGLE_CLIENT_SECRET`, `SAB_GOOGLE_HOSTED_DOMAIN` | Google; optionally one Workspace domain |
| `SAB_GITHUB_CLIENT_ID`, `SAB_GITHUB_CLIENT_SECRET` | GitHub |
| `SAB_OIDC_ISSUER`, `SAB_OIDC_CLIENT_ID`, `SAB_OIDC_CLIENT_SECRET`, `SAB_OIDC_LABEL`, `SAB_OIDC_SCOPES` | OpenID Connect |
| `SAB_CF_ACCESS_TEAM`, `SAB_CF_ACCESS_AUD` | Cloudflare Access |
| `SAB_LOGIN_ALLOW_DOMAINS` | Email domains whose people become members by signing in. Default: none |
| `SAB_LOGIN_REQUIRE_AMR`, `SAB_LOGIN_REQUIRE_ACR` | Claims a sign-in must carry |
| `SAB_REAUTH_REQUIRE_PROOF` | Refuse sensitive actions when the provider cannot prove a recent sign-in. Default `false` |
| `SAB_SESSION_IDLE_MINUTES`, `SAB_SESSION_MAX_HOURS` | 30 (5 to 1440) and 12 (1 to 168) |

A provider that is half configured stops the start.

**Protocol.** Authorization code with PKCE (S256), `state` and `nonce`; ID tokens verified with `jose`: asymmetric algorithms,
exact issuer, audience and nonce. GitHub: only the primary, verified address. Google: only
addresses Google is authoritative for, which are Gmail and Workspace accounts. Access: the signed assertion. The subject is
stored with its issuer or team. Requests to providers have their own fetch in `packages/auth`: `https`, hosts of the enabled
providers only, no redirects, 10 s, 1 MiB. Hard rule 7 is amended for it. Nothing a provider says is logged or shown, except
name and address of the person.

**Who may sign in.** One identity per person.

1. A known identity signs its person in, unless disabled.
2. Else a verified address equal to that of a person without identity binds it. Whoever made the person has invited them.
3. Else a verified address of a domain in `SAB_LOGIN_ALLOW_DOMAINS` makes a member, who has no workspace yet.
4. Else it is refused, with one page and one audit row for every reason. A callback that no sign-in of this browser began is
   refused too, but not counted or recorded: any web page can cause one, and could lock out a whole address with it.

The first owner is made as before (`admin init`, `cf:setup`) and signs in with that address. There is no setup page.

**Sessions** are in the database: the cookie `__Host-sab_session` holds an id and 32 random bytes, of which only the hash is
stored. At most 20 per person. Role and person are read at each request. Disabling, erasing, a change of role and unbinding end
them. State between redirect and callback is a sealed cookie, so a visitor writes nothing. Another site cannot start a sign-in.

**Recent sign-in.** Sensitive changes need one of the last ten minutes: stores, credentials, adding an own store login, roles, disabling
and erasing people, unbinding, admin tokens, customer data on, a wider limit of a grant that shows it, installing and removing
extensions, ending every session. How each provider proves it is as in the source project: Access by the login time of
`get-identity`, OpenID Connect by `auth_time`; GitHub, and Google without `auth_time`, count the round trip.

### Panel

`packages/admin-ui` (web) only renders: Hono JSX, no client framework, nothing from another host, every page works without
JavaScript. `packages/http-app/src/panel` has routes, sessions and forms.

**A form runs the route of the admin API it stands for**, inside the process: same schema, same role check, same audit row, same
answer. The panel has no operation of its own. So a rule exists once, and a screen cannot forget it. An audit row of a
person without a token comes from the panel or from a command on the server itself.

Every change is a POST with a CSRF token bound to the session and passes the Origin check. Limits: 120 requests a minute for a
session, 300 for a person. Headers: a Content-Security-Policy without inline code, `no-store`, no framing,
`Referrer-Policy: same-origin` (L-223).

**Addresses**: `/`, `/auth/sign-in`, `/auth/start/<provider>`, `/auth/callback/<provider>`, `/auth/reauth`, `/auth/sign-out`,
`/account/...` (everybody), `/admin/...` (owners and admins), `/assets/<name>.<hash>.<ext>`.

**Text of a manifest is hostile until it is installed.** The panel shows it escaped, with control and format characters written
out, and everything the model would read. Installing sends the digest that was reviewed; another text is refused.

### Personal workspaces

A workspace is `shared` (one credential, as before) or `personal`: it names a store and no credential, and each person of it adds
their own. The mode never changes, and a call never falls back to another credential.

- A person adds an integration (four values or bearer token), or signs in as an admin user of the store: user name, password and,
  if the store asks for one, the code of Google Authenticator. **Password and code are sent once and not kept.** The token is
  sealed, with the time it ends when the store tells. Then the person signs in again.
- The sign-in tries are limited: 5 in 15 minutes for a person, and for a user name of a store, because a store locks accounts and
  this server must not help to guess.
- Own logins are in a table of their own, so that no route for shared credentials can reach them. They are sealed for exactly this
  person, workspace, store, address, kind and user name. Admins see that there is one, and can delete it. Nobody else can add,
  test or use it.
- **Only the person makes a device token for a personal workspace, and only in the panel.** It acts as that person. The admin API
  refuses it for everybody, because an owner can make an admin token in somebody else's name.
- Without a login, or when it ended, the tools are listed as usual and answer `SAB_SIGN_IN_REQUIRED` with the address where to
  sign in. Nothing is asked of the store.
- Removing the grant, the workspace or the person removes the login.

### Admin API and command line

`workspace.create` takes `mode: "personal"` with `storeId`. New: `GET /users/:id/identity`, `POST /users/:id/unbind`,
`POST /sessions/end-all`, `GET` and `DELETE /personal-credentials`, `GET /workspaces/:id/catalogue` (what each pack and
extension adds to the tool list) and `POST /extensions/review` (what a manifest would add, without storing it). Installing takes
an optional `digest`, the one that was reviewed. Commands: `admin workspace add --personal`, `admin user unbind`,
`admin session end-all`, `admin personal-login list` and `delete`.

What people do about themselves (`/own/...`: their tokens, sessions and store logins) are operations of the same kind, but only
the panel runs them. The admin API does not serve them, because an admin token must not add a store login.

Audit actions: `signin.ok`, `signin.refused`, `signout`, `identity.bind`, `identity.unbind`, `session.end`, `session.end-all`,
`personal-credential.set`, `personal-credential.delete`.

## Consequences

- Every enabled provider is trusted for every verified address. Enable only those that check who owns it.
- Migration 2 rebuilds the table of workspaces, because SQLite cannot drop a NOT NULL. What stores looked like is read again.
- Requests to identity providers are a second way out of the server.
- Only Google Authenticator is supported as second factor of a store, as in the `login` command.

## Alternatives

- **A person's own login beside a shared one.** Flexible, but a call could use either, and the log would have to say which.
- **Keeping the password** renews without asking, but a leak of database and key would give away admin passwords of people.
- **Panel operations beside the API.** The source project did this and had to move the rules into shared functions later.
