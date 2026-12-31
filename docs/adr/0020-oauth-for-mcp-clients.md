# ADR-0020: OAuth 2.1 for MCP clients

- Status: accepted (2026-12-31)
- Date: 2026-12-31

## Context

A client reaches a team server only with a personal token that somebody pastes into its configuration. claude.ai, the mobile
apps and many IDEs cannot take one: they expect the server to name an authorization server, where the person signs in and agrees.
Phase 5 gave the server signed-in people. This is a port of the authorization server of `mirakl-bridge` (ADR-0001) with what its
review changed. The owner decided on 2026-12-31: what consent may choose, that OAuth is off by default, which clients may
register, and how long an approval lasts.

It has nothing to do with the OAuth 1.0a of a store integration (ADR-0004).

## Decision

### Roles and addresses

The team server is both authorization server and protected resource. The issuer is the origin of `SAB_PUBLIC_URL`. Each
`/w/<slug>/mcp` is a resource of its own: a token opens one workspace for one person, as a personal token does. Personal tokens
keep working.

It is served only with `SAB_OAUTH=true` **and** a sign-in provider. `true` without a provider stops the start. Otherwise every
address below answers 404 and nothing else changes.

| Address | What |
|---|---|
| `GET /.well-known/oauth-protected-resource/w/<slug>/mcp` | RFC 9728. The same for every well-formed slug, so that it does not tell which workspaces exist |
| `GET /.well-known/oauth-authorization-server` | RFC 8414. Names the registration endpoint only while self-registration is on |
| `GET`, `POST /oauth/authorize` | The consent page and its answer |
| `POST /oauth/token`, `POST /oauth/revoke` | RFC 6749, RFC 7009 |
| `POST /oauth/register` | RFC 7591, only while an owner has switched it on |

All but `/oauth/authorize` answer CORS for any origin without credentials, take no cookie and skip the Origin check, because clients
in a browser call them from their own origin.

Only the authorization code grant with PKCE (`S256`) and the refresh token grant. One scope, `store:read`; others are ignored.
`resource` is required and must be the exact address of a workspace. While OAuth is served, a 401 of an MCP endpoint carries
`WWW-Authenticate: Bearer resource_metadata="…", scope="store:read"`, with `error="invalid_token"` when a token was sent.

| Variable | Meaning |
|---|---|
| `SAB_OAUTH` | `true` switches it on. Default `false`: an upgrade adds no public address |
| `SAB_OAUTH_CLIENT_HOSTS` | Hosts whose apps may ask, comma-separated; `*.example.com` for a domain with its subdomains. Default: any public host |

### Clients

**Client ID Metadata Documents.** The `client_id` is an `https` address (path required; no user, fragment, dot segments or port;
at most 256 characters) of a document that names the same address and 1 to 10 redirect addresses. It is fetched through its own
path in `packages/auth` (hard rule 7 is amended): `https`, no redirects, 5 s, 16 KiB, JSON only, and **only for somebody who is signed in**. Private
addresses are always refused, whatever `SAB_ALLOW_PRIVATE_ADDRESSES` says for stores, and on Node the address that was checked is the
one connected to: here a stranger names the host. Limits: 20 a minute for a host, 10 new clients in ten minutes for a session. Kept for as long as the document's `max-age` says, between 5 minutes and
24 hours. Logos and links in it are never fetched or shown.

**Dynamic registration** is off until an owner switches it on. Anybody can then register a client, so it is shown as not verified.
At most 500; 10 an hour for an address. One that nobody approved in 24 hours is deleted, and one without a device that has rested
for as long as audit rows are kept. Switched off again, apps that are
connected go on.

**Redirect addresses**: `https`; `http` only to a loopback host, whose port may differ; or a private scheme of a native app, except
those a browser or an operating system runs. Compared exactly.

### Consent

`GET /oauth/authorize` checks the form of the request, then asks for a sign-in, then resolves the client, then the person's grant.
Until client and redirect address are verified, a failure is a page. After that it is a page with a link back. Only the person's
own answer leads there by itself, so the server never forwards anybody to an address of a stranger. That answer is a page that goes on
to the app and has a link too, not a redirect: browsers apply `form-action` to every further redirect of the app, which nobody knows.

The page shows who asks and what was verified about them, where the answer goes, the workspace, **every pack and extension the app
gets** (the ones on in the workspace and in the grant), whether the grant is limited to some stores, and who is signed in. For a
personal workspace without a store login it says so. The person approves or declines. Nothing is remembered: every authorization
shows the page.

**Customer data is a box of its own, not ticked**, and only there when workspace and grant allow it. The answer goes into the
`customerData` flag that every token has (ADR-0016), so a grant that gets customer data later does not give it to an app approved before.
Packs and extensions cannot be chosen: the grant is the one place for that, and what is taken from it is gone for the app with the
next request. What is added to it later is there for the app too; the page says so.

The request travels in the form, sealed with a key derived from the master key, bound to the session, for ten minutes and one use.

### Devices and tokens

**Each approval makes a device**: a row of `tokens` with `oauth_client_id` and a hash nobody has the text of. So every rule about
personal tokens holds: at most 10 for a person, revoked by them or an admin, ended with the grant, the workspace or the person.
Approving the same app for the same workspace again replaces it. `issued_by` is the person, so it works in personal workspaces:
it can only be made in their own browser session (L-243).

| Token | Prefix | Ends |
|---|---|---|
| Authorization code | `sabc_` | 5 minutes, one use; a second use ends the device |
| Access token | `sabo_` | 1 hour |
| Refresh token | `sabr_` | 30 days without use, changed on every use |
| Client secret (self-registered clients) | `sabs_` | with the client |

The device ends after 90 days, and everything with it. All are 32 random bytes, stored as a hash.

**A refresh token that comes back** after it was changed means two parties have it: the device ends. But real clients send the
same one twice at once, so for 30 seconds the same client gets the same new pair again, kept sealed until then, or until the new
refresh token is used.

An approval with nothing left to use, neither a code nor a refresh token, is ended by the purge, so that it does not take one of the ten
places.

### Limits

Counted by an HMAC of the address, so that no address is stored: `/oauth/authorize` 60 a minute for an address and for a session;
token and revocation 120 a minute for an address and 60 for a client at an address. A wrong code, verifier, refresh token or client
secret counts as a failed sign-in (ADR-0016). **A token this server once issued does not**, on any endpoint: access tokens end every hour, and
hosted clients send the requests of many people from one address, who would lock each other out (L-241). With OAuth off, personal tokens
count as before. **What the page of another site sends does not count either**, and has limits of its own: any page can make a visitor's
browser send a form, and would block their address. A refusal leaves at most
one audit row a minute for each kind and address.

### Panel, admin API and command line

`/admin/apps`: the apps, what was verified about them, their live devices; disabling one, which ends its devices, enabling it, and
the switch for self-registration. Owners and admins see it; only owners change it, with a recent sign-in. A person sees and revokes
their own apps under devices.

Operations: `GET /oauth/clients`, `POST /oauth/clients/:id/disable` and `/enable`, `GET` and `PUT /oauth/settings`
(`{ "selfRegistration": boolean }`). Commands: `admin app list`, `disable`, `enable`, `admin app self-registration on|off`.

Audit actions: `oauth.consent`, `oauth.deny`, `oauth.code`, `oauth.refresh` (one an hour for a device), `oauth.replay`,
`oauth.revoke`, `oauth.register`, `oauth.refused`, `oauth.client.disable`, `oauth.client.enable`, `oauth.settings.set`. They hold ids and
our own codes only.

### Storage

Migration 3: `oauth_clients`, `oauth_codes`, `oauth_tokens` and `tokens.oauth_client_id`. Used codes and changed refresh tokens
stay for the time audit rows do, a changed refresh token at least until it would have ended by itself, so that a late second use still
ends the device.

## Consequences

- One more kind of request leaves the server, to addresses that a client names.
- An app that is approved gets text of the store and may send it anywhere. The page says who it is, not whether it is good.
- Disabling an app is about one client id. Its publisher can use another one; `SAB_OAUTH_CLIENT_HOSTS` keeps a host out. That list is asked
  when somebody approves: what is connected goes on until it is ended.
- Whoever takes over the domain of a client id is that client.
- After a restore of an older database, apps may have to be approved again.

## Alternatives

- **On with every sign-in provider.** An upgrade would open new public addresses.
- **Choosing packs and extensions for each app.** A second place that narrows access, in storage, resolver, log and panel. The
  grant does it.
- **Signed access tokens.** No lookup, but a revoked one would go on until it ends, and the lookup is needed for the grant anyway.
- **An external authorization server.** The operator would have to run and connect one, and it knows nothing about workspaces.
