---
id: P10-06
title: Review, release
status: done
priority: high
depends: [P10-01, P10-02, P10-03, P10-04, P10-05]
adr: []
---

## Acceptance

- [x] Code reviews and security audit; findings fixed
- [x] Live check on both local stores
- [x] Guides, configuration reference, threat model
- [x] 0.10.0 released (2027-01-01)

## Review (2027-01-01)

Each part had a code review and a security audit by reviewers who did not write it, and the larger fixes were looked at again. No
critical finding. All that is counted here is fixed.

| Part | High | Medium | Low |
|---|---|---|---|
| Doctor and keychain | 0 | 2 | 5 |
| Quotas and telemetry | 0 | 2 | 5 |
| Query cache and Admin links | 0 | 3 | 6 |
| Code extensions on stdio | 2 | 6 | 7, and 3 in the second pass |
| Code extensions on the team server and the Worker | 2 | 4 | 8, and 4 in the second pass |
| MCP Tasks | 0 | 2, and 1 in the second pass | 5, and 1 in the second pass |
| Configuration files | 2 | 3, and 1 in each later pass | 8, then 3, then 1 |

The small follow-up (#60), the owner-only quotas (#57) and the faster import plan (#61) were reviewed by their maintainer alone.

Then a code review and a security audit of the phase as a whole, for what falls between the parts:

| Finding | Level | Done |
|---|---|---|
| An import could lift a grant out of quotas that the workspace gets later, and did not list it as wider access | low | Listed, and needs the flag |
| With a collector that does not answer, `serve` could take longer to stop than Docker waits | low | One time limit for all of the stop |
| The reference named too few settings that `serve` takes; the front pages named too few clients and no code extensions | low | Corrected |
| Where Node is told to use a proxy, it got the credential of an `http` store on this computer in clear text (found by hand) | low | Refused at the start |
| The plan of an import with 200 workspaces took 13 s and could pass the time limit of a request (found by hand) | low | 2 s |
| The VS Code form goes away in February 2027 | low | The new form |

## Live check (2027-01-01)

- The reference code extension listed products on both local stores. Its write was approved and sent on Mage-OS (P10-01); on Adobe
  Commerce it was only asked for a SKU that does not exist, and refused.
- Admin links: see ADR-0026.
- The query cache answered a repeated question on Adobe Commerce and said so.

## Release check (2027-01-01)

- npm has 0.10.0 as `latest`, with provenance. Installed in an empty folder, the command starts and `storeadmin-bridge/sdk` loads.
- The tarball of the GitHub release is the one on npm, its checksums match and its attestation verifies.
- The MCP Registry lists 0.10.0 as the latest. The image is there for amd64 and arm64, and the amd64 one starts.

## Not done

- Nothing was tried on real Cloudflare, with a real telemetry collector or in the real MCP clients.
- The Admin pages of invoices and credit memos: the stores have none.
- No configuration file near the size limits was imported on D1.
