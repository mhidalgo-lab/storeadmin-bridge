---
id: P11-01
title: Threat-model final review, with extensions as their own section
status: done
priority: high
depends: [P10-06]
adr: []
---

## Acceptance

- [x] Each row checked against the code and its tests; text corrected where it said more than is true
- [x] Extensions have a section of their own
- [x] Findings fixed, with tests

## Review (2027-01-01)

Four audits of 0.10.0 (`d3df9cf`) by reviewers who did not write the code: core and stdio, extensions, team server, and hosts with the
supply chain. They are the project's own, not the external review (P11-02). Every row was compared with the code. That a test fails
without its control was read, not tried.

| Finding | Level | Done |
|---|---|---|
| A hostile project folder could run its own program with the store secrets: npx takes a package, a registry and even `sh` and `node` from the folder a client starts it in. Reproduced with npm 11.16 | high | A launcher in the plugin; snippets and guides use the installed program; `doctor --clients` warns; T53. The first fix (`--prefix`) did not hold: the review of it planted a `sh` |
| One address without an account could use up the daily writes of D1 with requests to the OAuth addresses | medium | A share of its own, then each isolate counts by itself; refusals are remembered |
| A search by category told a person with a limit which products are also in a category of another website | low | Answers as for an unknown category |
| A `generate_coupons` that stopped half way said that nothing changed | low | Unknown outcome |
| With stdio, `SAB_LOG_LEVEL=warn` removed the only record of changes | low | Always written |
| An update of an extension did not say that its modules, platforms or the read before a change were different | low | Said |
| The plan of an import left out which fields a tool that changes something shows | low | Shown |
| `extension check` left out where the failure message of a change comes from | low | Shown |
| Enabling a person again brought back their tokens, also a stolen one | low | Disabling revokes them, and enabling those that an older version left |
| A proxy with a public address that is not configured: one client could lock out all, and the model said nobody is blocked | low | The log warns; T6 corrected |
| Remote admin commands sent the admin token to a proxy in clear text, or without certificate checks | low | Refused |
| `get_order` shows the coupon code used on an order, also without the pack for promotions | low | Accepted: it belongs to the order. T31 says it |

Corrected in the text: T1, T5, T6, T8 to T11, T13, T16 to T20, T31, T40 and T43. New: T53 to T59.

## Not checked

- A real store, a real Cloudflare account, a real identity provider, and the keychains of Windows and macOS.
- Whether each client starts a server in the project folder. Claude Code does.
- On Windows, which clients look for `npx` itself in the open folder.
- Which answer a real store gives when it stops in the middle of generating coupons.
