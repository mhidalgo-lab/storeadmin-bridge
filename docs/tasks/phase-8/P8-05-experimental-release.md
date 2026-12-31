---
id: P8-05
title: Review and release marked experimental
status: doing
priority: medium
depends: [P8-02, P8-03, P8-04, P8-07]
adr: [0022]
---

## Acceptance

- [x] Code review and security audit; findings fixed
- [x] README, guide, configuration reference and threat model say what is experimental
- [ ] 0.8.0 released (the owner merges the version pull request)

## Review (2026-12-31)

One combined review and audit of the core and the command line, then a code review and a security audit of the team server, by reviewers
who did not write the code. Nothing critical or high.

| Finding | Level | Done |
|---|---|---|
| Any 400 or 403 of Adobe's sign-in counted as a wrong secret and was remembered until a restart | medium | Only a refused client counts. Other problems have their own message and are tried again after a minute |
| An extension could read the headers of webhooks, which can hold keys | medium | `webhooks`, `eventing` and `oope_...` are denied, like `oauth2ac` and `system/config` |
| A member whose Adobe account the store refuses was told to check a client id and secret they do not have | medium | A message of its own |
| A token that the store does not know caused a new sign-in at Adobe with every call | low | Waits a minute |
| Cloudflare's log line of each request holds the whole address and headers, so also codes of a sign-in, at Adobe or at an identity provider | low | Off, with query strings removed; `cf:setup` corrects the old default |
| The Adobe app could be taken away while Adobe answered, and the login was stored | low | Checked again before storing |
| Refused ways back from Adobe left no trace | low | An audit row and a log line |
| The guide was wrong on when a refused secret is sent again by the team server | low | Corrected |
| `diagnose_product` promised a comparison it does not make on SaaS | low | Says so |
| Tests that did not test what they claimed, or were missing | low | Corrected and added |

## Not done

- Nothing was checked on a real tenant (P8-06), so the ways Adobe answers are those of its documentation.
- The sign-in with an Adobe ID uses no PKCE: Adobe's documentation of a Web App credential describes the client secret only.
