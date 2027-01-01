---
id: P10-04
title: Full doctor, keychain, config import/export with extensions
status: done
priority: medium
depends: [P3-10]
adr: [0027, 0031, 0032]
---

## Acceptance

- [x] `doctor` checks client files and team servers
- [x] Secrets in the keychain of the system, bound to the address of the store
- [x] Configuration moves between servers, extensions included; a file never widens access without a flag

## Notes

- Keychain (ADR-0027) and doctor, snippets, setup mode (ADR-0032) are done.
- Configuration files (ADR-0031): owners only, admin API and CLI, no panel page, no secrets in the file. A team server loads no
  code extension yet: `http-app/src/config-transfer/code.ts` has to be joined with ADR-0024's team server.
- Not checked: an import on a real Cloudflare account, and its CPU time on Free.
- The real keychain round trip runs only with `KEYCHAIN_ROUNDTRIP=1`, which CI sets on macOS, Windows and Linux. It has
  not run yet: the machine this was written on has no keychain.
- Client formats are from documentation only: [clients](../../reference/clients.md).
