---
id: P0-05
title: Spike: from store schema to extension draft
status: doing
priority: high
depends: [P0-04]
adr: [0003]
---

Decides whether `extension init --from-store` is realistic.

## Acceptance

- [ ] Schema read with an integration credential, in developer and production mode
- [ ] Size and time for the full schema and for selected services
- [x] Cron manager, Magefan blog and Mage-OS returns installed on a local store (`dev/local-store`)
- [ ] Returns turned into a hand-written manifest, and the same one drafted from the schema; the other two drafted only
- [ ] List of what the schema does not say (descriptions, personal data, search fields)
- [ ] If the schema cannot be read: fall back to drafting from the module's `webapi.xml`, and say so in ADR-0003
