# Threat model

What the team server protects, from whom, and what it does not. For the server on your own computer, T1 to T4 apply.
Report problems as [SECURITY.md](../SECURITY.md) says.

**What is worth protecting:** the master key; the sealed store credentials and people's own store logins, with the access they
give; personal tokens and browser sessions; who may see what (grants, store limits); the data of the stores, customer data most of all; the audit log.

**Who is trusted:** the operator of the machine, who can read everything; each enabled identity provider, for who owns an
address; owners, with every store; admins, with the data
of the workspaces they manage. **Who is not:** the internet, the people of a workspace towards each other, text that comes
from a store, and the assistant that acts on it.

| Id | Threat | What stops it | What remains |
|---|---|---|---|
| T1 | Text in a store (a product name, an order comment) gives the assistant orders | Everything from a store is in a marked envelope with a random id (ADR-0009). No tool writes | The model may still believe it. It can only read |
| T2 | A secret in a log, answer or error | `Secret` wrapper, redacting logger, no secrets in arguments, no store text in our messages | What an administrator types elsewhere |
| T3 | A malicious extension | Data, not code (ADR-0014). Only GET and GraphQL queries. The person installing reviews what it reads and says; its digest pins it | Its descriptions are trusted by the model: review them |
| T4 | A tool changes the store | No tool of another kind can be registered (ADR-0011) | An integration often has more rights than reading. A stolen credential has them too |
| T5 | A stolen personal token | 256 random bits, stored as a hash, ends by itself, one workspace for one person, revoked with the next request | It works from any computer until then |
| T6 | Guessing tokens, or locking others out by failing | One answer for every refusal; 30 failures a minute for one client address | Behind a proxy that is not in `SAB_TRUSTED_PROXIES` nobody is blocked: limit there |
| T7 | One project sees another one | One query must match token, person, workspace and grant. Every request gets its own server and context. Shared caches are kept by credential and revision | |
| T8 | A person sees websites outside their limit | Codes are resolved for each call, searches are filtered, every row is checked, a hidden record answers like a missing one, a tool that cannot keep to it is not offered (ADR-0017) | What ADR-0017 lists: extension tools that pass the store view to the module trust the module; a stock shared by websites is shown |
| T9 | An admin goes beyond their role | Only an owner manages stores, credentials, extensions, owners and admins, makes workspaces, and switches customer data on. A token an admin makes for somebody never shows customer data. The role is read after the whole request has arrived. Each change and its audit row are written together | An admin can give themselves access to a workspace, but not to customer data, and can make tokens for members. Tokens they made for others go on when they leave: look for them in `token list` and revoke them. The log shows all of it |
| T10 | The server is made to call an internal address | Only an owner adds a store. `https` only. The address and what its name resolves to are checked when saved, at start and before requests. No redirects | The check and the connection look the name up separately, so a name that changes in between gets through. Close private ranges in the firewall of the server |
| T11 | A database or backup is stolen | Credentials are sealed with the master key, which is not in it. Tokens are hashes | Names, e-mail addresses, grants and the audit log are readable |
| T12 | The database is changed | A sealed secret is bound to its store, address, kind and user name: it cannot be moved to another address | Whoever can write to it can change grants, and add a token that acts as anybody, with their own store login too |
| T13 | The master key is lost or leaks | Only in the environment. It can be rotated without entering the credentials again | Lost: enter them again. Leaked together with a database: replace them in the stores too |
| T14 | One person uses up the store | Limits a person, a device and a credential, across processes; nobody holds every slot; a pause the store asks for is for everybody. What cannot be checked is refused | People who share a credential share its speed |
| T15 | A wrong password locks the admin user of the store | A refused one is not sent again until a new one is entered. A team server remembers it in the database and lets one request at a time send a password, over all processes. A test by an owner sends it once | |
| T16 | A web page calls the server through a browser | Only the `Host` and `Origin` of `SAB_PUBLIC_URL`. The API always needs a token and never takes a cookie. Forms of the panel need a token bound to the session | |
| T17 | An action is denied, or its trace removed | An audit row for each call, change and refused sign-in, with names of arguments and never values | The operator can change the database. Rows of calls are written after the call |
| T18 | Personal data reaches people who do not need it | Hidden unless workspace and grant both allow it; never stored; not in the log | What the assistant's provider does with an answer |
| T19 | A dependency, action or image is tampered with | Exact versions, a waiting time for new ones, pinned actions and base images, provenance. The image has no shell and runs without root | |
| T20 | On Cloudflare, somebody without a token uses up the daily writes or the requests of the plan | Failed sign-ins write to the database up to 100 at once, then 10 a minute for each isolate; a limit at the edge, 600 requests a minute for one address, comes before any database work | Many addresses together, or requests that Cloudflare counts before the limit: use Paid |
| T21 | Setup takes over or destroys something: another Worker, a host name, the only copy of the master key | It stops at a Worker or database it did not make, asks before it takes a host name, and saves every key in a file before it uploads it | Who can deploy to the account can do all of it by hand |
| T22 | Somebody signs in as another person | Only an address the provider has verified counts. The first sign-in binds the account of the provider, with its issuer or team, and from then on only that account is this person. PKCE, `state` and `nonce`; another site cannot start a sign-in | A provider that does not check who owns an address lets anybody in as anybody invited: do not enable one. Before the first sign-in, whoever owns the invited address is the person |
| T23 | A session is stolen or outlives its reason | `HttpOnly`, `Secure`, `__Host-` cookie; the database has only a hash. 30 minutes without use, 12 hours at most. Person and role are read at each request, and again after a form has arrived. Disabling, a change of role and unbinding end it at once | Until then a stolen cookie works. Changes that matter most need a sign-in of the last ten minutes |
| T24 | Hostile text attacks the panel: a manifest, a name, a value from a store | Everything is escaped, hidden and direction characters are written out, scripts only from the server itself, no inline code, no framing. Installing takes the digest that was reviewed | |
| T25 | One member uses the store login of another | It is sealed for person, workspace, store, address, kind and user name, and read by the person of the token. A token for it can only be made in the browser session of its person, not with an admin token, which an owner could make in their name. No shared login steps in when one is missing | The operator could change the code, and whoever can write to the database could add a token for that person (T12) |
| T26 | The server is used to guess store passwords, or to lock accounts | Five tries in 15 minutes for a person, and for a user name of a store over all persons. Password and code are sent once and never kept | A member can lock a store account whose name they know, as at the store itself |

Each line that names a rule of the code has tests; those between projects and people are in
`packages/http-app/test/isolation.test.ts`, those on store limits in `packages/core/test/store-limit.test.ts`, those on
personal store logins in `packages/http-app/test/personal-login.test.ts`.
