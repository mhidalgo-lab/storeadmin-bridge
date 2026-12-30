---
id: P5-06
title: Browser tests, security review, docs, release 0.5.0
status: doing
priority: high
depends: [P5-01, P5-02, P5-03, P5-04, P5-05]
adr: [0019]
---

## Acceptance

- [x] Browser tests in CI
- [x] Code review and security audit; findings fixed
- [x] Panel guide, configuration reference, threat model
- [x] Live check on a local store
- [ ] 0.5.0 released (the owner merges the version pull request)

## Review

One code review and two security audits, each by somebody who had not written the code. Fixed before the merge, each proven one with
a test:

| Finding | Severity |
|---|---|
| An owner could use a member's store login: make an admin token in their name, and with it a device token (L-243) | high |
| `cf:setup` forgot personal logins when it decided whether an old master key may go (L-244) | medium |
| A web page could lock an address out of sign-in with requests that carry no credentials (L-241) | medium |
| Google does not vouch for addresses outside Gmail and Workspace: those accounts are refused | medium |
| Sessions outlived the provider they came through | low |
| Accented spellings of a store user name each had their own tries | low |
| A workspace page offered only the first 100 people; any change of a grant with customer data asked for a new sign-in; the way back from it could end on a page that does not exist | medium |

Left as it is: when two people save the same settings at once, the last one wins, as in the admin API. Extension versions and the
customer data box are guarded.

Live, on Mage-OS 4.2.0 and Adobe Commerce 2.4.9 with two-factor sign-in: `dev/local-store/personal-login-check.ts`. The store ends
such a login after one hour. Not tried: a real identity provider, and a deployed Worker.
