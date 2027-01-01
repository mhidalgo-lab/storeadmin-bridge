# Launch checklist for 1.0.0

What must be true before 1.0.0 (task P11-04). A line is ticked only with the evidence named.

## Conditions

- [ ] The [external security review](../security/external-review-brief.md) is finished, and its findings are fixed or accepted with an
  ADR. Decided by the owner on 2027-01-01; nobody is chosen yet (P11-02)
- [ ] The [contract file](../reference/contract.txt) was read name by name: after 1.0 a new name is a breaking change
  (ADR-0033), and questions 8 to 10 of the [decisions](../pending-decisions/phase-11.md) are answered
- [ ] No open finding above low

## Known and not checked

Not conditions. The documents say that they were not checked. Each one that is done before 1.0 makes it a better one.

| Check | How | Task |
|---|---|---|
| Each client with its snippet, and OAuth of the web and mobile clients against a server on the internet | [Clients](../reference/clients.md), [connecting apps](../guide/connect-apps.md) | P6-03 |
| The scheduled job, code extensions, an import and the shared cache on real Cloudflare. The account needs a free Cron Trigger | [Cloudflare](../guide/cloudflare.md) | P10-02 to P10-04 |
| Telemetry in a real collector | [Observability](../guide/observability.md) | P10-05 |
| MCP Tasks with a client other than that of the SDK. Experimental | ADR-0030 | P10-05 |
| Links to the Admin opened in a signed-in browser | ADR-0026 | P10-03 |
| Cloud Service on a real tenant. Experimental until then | ADR-0022 | P8-06 |

## Before the release

- [ ] README, SECURITY.md, the support policy and the guides describe 1.0: no "0.x", no "until 1.0"
- [ ] Deprecated names that should not live through 1.x are gone
- [ ] `docs/reference/clients.md` is looked at again: versions and dates
- [ ] Every channel's text says "unofficial", and what is off by default: npm, MCP Registry, image, plugin
- [ ] `main` is green, macOS included
- [ ] A major changeset that says what 1.0 promises

## After it

- [ ] npm, image, GitHub release and MCP Registry verified as in [releasing](releasing.md)
- [ ] The site shows 1.0.0
- [ ] Announcement: what it does, unofficial, read-only until allowed, what 1.0 promises, where to report a vulnerability
