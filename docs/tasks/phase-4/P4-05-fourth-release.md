---
id: P4-05
title: Review, staging check, release 0.4.0
status: in-progress
priority: high
depends: [P4-01, P4-02, P4-03, P4-04]
adr: [0018]
---

## Acceptance

- [x] Code review and security audit; findings fixed
- [x] Staging check on Cloudflare against a real store
- [ ] 0.4.0 released (the owner merges the version pull request)

## Staging check, 2026-12-30

On Workers Free with a throwaway Mage-OS store behind a temporary tunnel: setup, setup again after it stopped halfway, tools
with and without extensions, CPU time, a new owner token, giving the Worker a new master key, refusals, the edge limit and
the removal. Not checked there: the scheduled job, because the account had no Cron Trigger left. Its tests run in workerd.
