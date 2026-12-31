---
id: P6-03
title: Real-client matrix, review, release 0.6.0
status: doing
priority: high
depends: [P6-02]
adr: [0020]
---

## Acceptance

- [x] End to end with the MCP SDK client, on Node and on the Worker
- [x] Browser test of the consent page
- [x] Code review and security audit; findings fixed
- [x] Guide for connecting apps, configuration reference, threat model
- [ ] Matrix of real clients
- [x] 0.6.0 released (the owner merges the version pull request)

## Review (2026-12-31)

One code review and two security audits, by reviewers who did not write the code. Nothing critical or high.

| Finding | Level | Done |
|---|---|---|
| A web page could get the address of its visitor refused by sending wrong token requests | medium | Not counted, limits of its own |
| An approval with nothing left to use looked alive and took one of ten places | medium | The purge ends it |
| Approve failed for apps that send the answer on to another address (found while checking a suspicion) | medium | A page that goes on by itself, `form-action 'self'` |
| A body held back stretched the 30 seconds of an old refresh token | low | Time read after the body |
| An old refresh token led to the newest one inside the 30 seconds | low | No second answer once the new one is used |
| A short audit retention forgot changed refresh tokens too early | low | Kept until they would have ended |
| Self-registered apps filled the 500 places for good | low | Rested ones without a device are deleted |
| Without a client address, one stranger could stop everybody who uses an app | low | Counted by what was presented |
| Repeated refusals used up the audit rows of others | low | Repeats are remembered |
| A name of many emoji made Approve fail; a name could end like a verified one; a refused host was not logged | low | Fixed |
| Failed sign-ins were counted differently with OAuth off | low | As before |
| Special IPv6 ranges counted as public | low | Refused |
| Disabling an app is about one client id; a narrower host list does not end connections; a link can use up a person's ten new apps | low | Written down: ADR-0020, T27, T29, guide |
| An app address that no browser can read gave an error after Approve (found when the fixes were checked) | low | Refused when it registers |
| Every request without an account to `/oauth/token` and `/oauth/authorize` writes a row for its limit | low | Left: about what the Free plan of Cloudflare allows in requests anyway |

## Not checked

- Real clients against a server on the internet: the documents that Claude, Claude Code, VS Code and Cursor publish are accepted, no
  more. Look at web clients that sign in through a popup: the panel's `Cross-Origin-Opener-Policy` may cut them off.
- The scheduled job on Cloudflare.
