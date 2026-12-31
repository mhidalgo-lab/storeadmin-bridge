# Lessons learned

Carried over from mirakl-bridge: the lessons that are not about its platform, with their numbers. Lessons of this
project start at L-300. Task, phase and host details in them are those of the project they come from, and orders, shops
and roles are its examples.

## MCP and clients

**L-001 Tool descriptions are the interface.** Models pick tools from names and descriptions alone. Start with the
purpose, name the confusable neighbour, say whether the tool pages, and keep it short.

**L-002 `tools/list` is paid on every turn.** Every byte of schema and description is context the client re-sends.
Keep a size budget and treat growth as a decision; keep the tool count small and merge near-duplicates behind a
`kind` argument.

**L-003 Validate input yourself.** SDK validation errors are generic and may echo the value. Our own validation
names the argument, gives a hint and never echoes.

**L-004 stdout belongs to the protocol.** One stray `console.log` breaks a stdio client.

**L-005 Errors are results, not crashes.** A tool error returns `isError` with a stable code first in the text
(`SAB_CODE: …`), a hint and machine-readable `_meta`, so a model can recover.

**L-006 Setup mode beats a crash.** Without configuration the server still starts and offers one tool that explains
what is missing.

**L-007 Configure stdio servers through the client, never through flags.** Secrets in command lines end up in process
lists and shell history.

**L-008 Generate every copy of a client entry from one module, and test the committed copies.**

**L-009 Annotations are hints most clients ignore.** Safety never depends on them.

## Tool design

**L-010 Shared argument vocabulary.** The same concept has the same argument name everywhere (`connection`,
`order_id`, `commercial_id`, `shop_ids`, `limit`, `cursor`…).

**L-011 Cursors are opaque and bound.** A cursor carries the tool, connection and filters it belongs to and is
refused elsewhere; everything it carries is re-validated.

**L-012 Composite tools declare worst-case cost.**

**L-013 Report what was read, nothing more.** A diagnosis returns per-check status (pass, attention, fail, unknown,
info) instead of a confident story; a check that could not be made is `unknown`.

**L-014 Never turn missing data into zeros or confident claims.** Fields are read defensively; a wrong type is
absent.

**L-015 Everything that came from upstream is untrusted; make the envelope unforgeable.**

**L-016 Keep identity on every row.** Lines carry their order id; offers carry their product SKU and shop.

**L-017 Validate at the domain level before calling upstream.** Role mismatches, list sizes, id formats and dates are
refused before a request is spent.

**L-018 A prompt's text names exactly the tools in its `uses`, and its arguments are quoted.**

## Upstream client

**L-020 Retry only what is safe to retry.** 429, 502, 503, 504 and network errors; full jitter; a small cap; a long
`Retry-After` means give up and say so.

**L-021 Cap bytes before parsing.**

**L-022 The instance is first-class configuration; credentials never follow redirects.** The upstream URL never
comes from a tool argument, and a 3xx is reported, not followed.

**L-023 Stay well under the provider's limits.** Per-credential concurrency defaults to 3.

**L-024 Classify errors precisely.** 400 (rejected parameters), 401 (credential), 403 (role or permission), 404 (not
found or API not enabled) need different next steps.

**L-025 Never build upstream requests from strings.**

## Supply chain and release

**L-030 Pin everything, wait before upgrading.** Exact versions, a minimum release age, SHA-pinned actions.

**L-031 Release is off until someone turns it on.** The pipeline exists and is tested, gated by a repository
variable and an approval environment.

## Team hosts

**L-200 Treat HTTP as stateless and serve both protocol eras.** No session affinity; every request carries what it
needs.

**L-201 Never share in-flight I/O between requests on Workers.** A promise created in one request cannot be awaited
in another; caches hold completed values only (the OAuth token cache already does).

**L-202 Per-process limits are not deployment-wide.** Budgets and rate limits that must hold across instances live in
storage.

**L-203 Device tokens are random, typed, hashed and shown once; bind each to one workspace.**

**L-204 Envelope encryption for stored credentials; keep the master key away from the data.**

**L-205 Defend local servers against DNS rebinding; derive security headers from the public URL.**

**L-206 Prefer bring-your-own-key (pass-through) when a team does not want a shared credential.**

**L-207 An authentication step that costs upstream calls needs its own budget.** The OAuth exchange already spends
the call budget.

**L-208 A framework adapter that swaps the global `Request` and `Response` breaks web-standard handlers.** The Hono Node
adapter replaced the process-global classes with its own, and our app and the MCP SDK, which build native objects, no
longer mixed. A small `node:http` adapter that keeps native objects (about 70 lines) was safer than the dependency, and
also gave us the socket.

**L-209 The client address comes from the socket, never from a forwarding header.** A header is the caller's to set, so
limiting by it lets an attacker choose whom to lock out. The cost: behind a reverse proxy all clients share the proxy's
address, so the failure limit must be paired with proxy-level limits (a known limitation).

**L-210 Every authentication failure answers the same way; the reason is for the operator's log.** Unknown, revoked,
expired, wrong-workspace, disabled and no-grant tokens give one 401 and one body, so a response never confirms that a
token or a user exists.

**L-211 Record an admin change and its audit row in one transaction; never let a tool-call audit change a result.** A
change without a record is the worse failure for configuration, a lost row is the lesser one for a read that already
happened.

**L-212 Limit checks fail closed.** When the store that holds the limits cannot answer, refuse the request (503
`SAB_SERVER_BUSY`, or a tool result `SAB_RATE_LIMITED` with limit `unavailable`) rather than serving it unmetered.

**L-213 Check stored configuration against today's policy at start, not only when it was saved.** The policy (allowed
domains, private addresses) can change after an instance was stored; `serve` refuses to start and lists every instance
that no longer fits. Also open every stored secret once at start, so a wrong master key is found at boot and not at the
first tool call.

**L-214 Probe a credential before storing it.** A key that does not authenticate, or that authenticates as the other
role, is refused with a hint and nothing is stored; an inconclusive probe stores `unknown` rather than guessing.

**L-215 A tool that reads through other tools must narrow or skip each part, never read unfiltered.** A composite report
that includes a one-shop import list would have returned every shop's imports to a person limited to several. Scope is a
required field of every tool (here `storeScope`) so a new tool cannot forget it.

**L-216 Rotate in the order that keeps the server able to open what it reads.** Secrets are opened on every request, so a
server that still has only the old key cannot read secrets already re-wrapped under the new one: give the server both keys
first, then re-wrap, then drop the old one.

**L-217 Documentation commands should be executed, with a secret scan.** Every marked command of the self-hosting guide is
run by `pnpm check:guide` against the fake store, including a real `serve` and the remote admin CLI, and every
output and the server log are scanned for the keys and tokens the session handled.

**L-218 A background table nobody purges is a retention bug.** The limiter tables hold client addresses and key
fingerprints and have no purge, though the audit log has one: retention has to be decided for every table that holds
identifiers, including the ones that look like plumbing.

**L-219 Single-flight without a shared promise.** On Workers the usual single-flight (keep the pending boot promise
and let every request await it) is exactly the cross-request promise L-201 forbids. Keep the completed result in a
field, and let a request that finds a boot in progress poll that field on its own timers, then boot by itself after a
short wait; a failed boot is a field too, with a growing pause. The same rule removes in-process FIFO queues where one
request waits for another's release: on Workers the shared leases in storage keep the cap instead.

**L-220 Make a shared suite portable by swapping one import, not by forking it.** The Phase 2 HTTP suites build every
app through `openSqliteStorage(':memory:')`; the Worker's test project aliases that one module to a D1 shim that empties
the database per harness, and the same 13 suites run on workerd unchanged.

**L-221 Account-wide platform quotas are shared with Workers you do not own.** Per-invocation limits can be tested in
isolation; account-wide ones (5 Cron Triggers on the Workers Free plan) depend on whatever else the account runs, and
the first real deploy found the account already full. Use as few account-wide resources as possible: one trigger that
runs every job on its own schedule beats one per job. Recognise the platform's refusal in the setup script and say
what to do, because the tool's own output cuts the reason off.

**L-222 Measure CPU where it is billed, and profile where you can.** The Node bench said 4–6 ms a call; workerd said
11–17 ms for the same code, mostly code not yet compiled in isolates that see few requests. A Node profile still found
the waste (a whole MCP server built per message, a body parsed twice), and fixing it helped on both. Neither number
alone was enough.

**L-223 A strict referrer policy can break your own form posts.** The panel first sent `Referrer-Policy: no-referrer`.
Browsers then send `Origin: null` on a form POST, and the Origin check (which exists to refuse other sites) refused the
panel's own forms. `same-origin` still sends nothing to other sites and keeps the Origin header on our own pages. The
unit tests missed it because they set the header by hand; the browser suite found it on the first form.

**L-224 Parallel agents duplicate helpers, and the integration is where it shows.** Four branches written side by side
each needed the same small things and each wrote them: two `OpContext` types with different fields (one for the
people operations, one for the resource operations), two `listForUser` queries, and a flash code that meant one thing
on one screen and another on a second. Nothing failed in the branch; the merge did (type errors, a wrong message on
screen). Give a shared concept one owner and name it in the task before work splits; after a merge, grep for the
second definition of every type and helper the branches added.

**L-225 Google sends `auth_time` only when you ask through `claims`.** Re-authentication needs proof of when the person
last typed their password. Generic OIDC providers honour `max_age=0` and `prompt=login`; Google documents neither, and
returns `auth_time` only when the request carries a `claims` parameter asking for it (and, for some projects, only when
enabled in the project). Without it the round trip is all the server can count. Say so in the guide instead of
promising more than the provider gives.

**L-226 A capability that was safe can become a hole when a new per-person secret arrives.** In Phase 2 an admin could
make a device token for anyone with a grant: harmless, since the grant was the only thing behind it. Phase 4 added
personal keys and owner-only data switches, and the same capability then reached a person's own store key and data the
switches were meant to keep from admins. Nothing in the old code changed; the review of the new feature found it. When
a feature adds a secret or a switch, list every existing action that acts "as" another person and check each one.

**L-227 A scanner that follows every link will press sign-out.** The ZAP spider, running as the owner, loaded a page,
found the sign-out form (on every page, with a valid CSRF token) and submitted it, so everything after ran signed out and
the authenticated scan looked clean. Exclude the sign-out path and turn off form submission in the spider, and check in
the run that the session is still alive at the end.

**L-228 Strict refresh-token rotation needs a short grace, and the grace must not mint a second pair.** Rotating a
refresh token on every use and treating any reuse as theft is the safe rule, and real clients break it: they send the
same refresh token twice at once (two tabs, a retry after a timeout), and the second request looks exactly like a
replay. Revoking the family for that locks honest people out. Re-minting a pair for the second request would avoid the
lock-out but leave two live pairs from one rotation, which is what rotation exists to prevent. So the first request
stores its answer, sealed, on the old row for 30 seconds, and a second use by the same client in that window gets the
same pair back. Only a use after the window is a replay. The residual (a thief who is quicker than the owner inside the
window) is written down in the threat model.

**L-229 Reuse the one revocation unit you already have, and make its row useless as a credential.** OAuth needed
per-connection revocation, the cap on live connections, revoke-on-grant-delete and per-device limits, all of which
device tokens already had. Instead of a parallel set, every consent makes an ordinary device row and every OAuth token
points at it, so ending the device ends the whole family and every existing rule applies without new code. The row's own
hash is the hash of random bytes nobody keeps, so the same row can never be presented as a bearer token even though it
sits in the table the MCP endpoint reads.

**L-230 A review command is part of the attack surface.** `extension check` was how a person decided whether to trust a
manifest, and it printed the manifest's own text to a terminal and left out parts the model would read. A tool that people
use to judge untrusted input must write out control characters and show everything that has an effect; test it with a hostile
input, like the thing it reviews.

**L-231 Every path that shows a value needs the same privacy rule.** Fields marked as customer data were hidden, but the same
value could leave as a label, as a failure message or as a yes or no to a search. When a rule hides something, list every
other way out of the answer, not only the main one.

**L-232 A live check that passes when repeated is still a finding.** The Commerce check failed once in several runs. The cause
was a missing notification when only the list of modules changed, not the test. Find why it failed before running it again.

**L-233 A permission must be checked after the last thing the caller controls.** The role was read when the headers of a
request arrived, and the change was made when its body did. Whoever held the body back kept a role they had lost. Read all of
the input first, then check, and check again after a long wait for somebody else.

**L-234 A key that a second person has seen is worth what it can do later.** Admins could not give out customer data, but
could make a token for somebody and wait until an owner did. Ask of every credential not only what it opens now, but who may
have a copy when that changes.

**L-235 Keeping one slot free stops one busy person, not two.** Fairness needs those who wait to go first. A limit per person
only bounds each of them.

**L-236 Test the end of the process as a feature.** What runs when the server stops lost its audit row and kept its slots, and
only a test with a store that never answers showed it. The library in between had stopped waiting at the abort.

**L-237 Commands to paste are code without tests.** The first guide changed the master key with six shell lines. When one of them
failed, the next ones overwrote the only copy of the old key. What can destroy something belongs in a script that stops, can be
run again and has tests.

**L-238 A rule about when something may begin belongs to the thing that begins it.** "No look at the store beside a call" was
checked by one of two callers, and the test used the one tool that never reaches the other. The measured limit was wrong until
the real platform refused a call.

**L-239 Taking over from a slow start must not throw its result away.** Each request that lost patience made the start before it
worthless, so that traffic kept the server from ever being ready. Whoever finishes first serves everybody.

**L-240 The answer of a call must come after its last request.** `Promise.all` answers at the first failure, and what still runs
is cut off by the platform with its slot in hand.

**L-241 A limit on failures can be spent by somebody else.** Each refused callback of a sign-in counted against the address it
came from, and any web page can send its visitors to a callback. Count only what the visitor could have begun here.

**L-242 "Not found" is the wrong answer to "not yet".** A person without a store login got no tools, so the message that says
where to sign in could never appear. When something is hidden because it cannot work, ask whether the person can change that.

**L-243 "Only the person themself" needs to know how they came.** The rule compared the actor with the owner of the token, but an
owner can make an admin token in anybody's name and so be the actor. Where the point is that it is really that person, ask for
something nobody else can issue.

**L-244 A second table of secrets must be in every place that counts the first.** The server rotated both, and the setup script,
which decides when the old key may go, looked at one. Search for the first table by name when a second one is added.

**L-245 Check a validator against what the real parties publish.** The rule for client documents refused every grant type it did not
know, and its tests used invented documents. Those of claude.ai and VS Code name one more, so both would have been refused. Ask
for what you need, ignore the rest, and read the real documents once before a release.

**L-246 A permission given for one address must not serve another.** `SAB_ALLOW_PRIVATE_ADDRESSES` is for stores an owner chose. Read by
the fetch for client documents too, it would have let a stranger's address reach the private network.

**L-247 `form-action` follows every redirect.** A form whose answer redirects to an app is checked against the policy at each further
redirect too, in Chromium. An app that sends its answer on to a second address, as VS Code's does, would have failed after Approve
although every test passed. Answer with a page that goes on by itself.

**L-248 An open form is a way to act as the visitor.** An address that counts failures and takes a plain form can be used by any web page
to block its visitors, without CORS and without a cookie. Do not count what carries the `Origin` of another site.

**L-249 An invented store must compare as the database does.** It kept `true` for a flag and was asked for `1`, so a report over active
rules found none and still said "0 findings". Whenever a new kind of value is filtered, look at what the real store matches.

**L-250 A count of nothing looks like good news.** A report that reads no rows must be tested with rows it has to find, on a real
store too: "no conflicts" is what a broken filter says as well.

**L-251 A row dropped after the search still shows in the pages.** Whoever can search by a name and count empty pages can spell out what is hidden.
Let the store filter, or do not send it the question.

**L-252 Two things that fit in pairs can be wrong together.** Rules compared two by two looked right in every test with two rules. Where order
matters, test with three.
