---
id: P10-04
title: Full doctor, keychain, config import/export with extensions
status: todo
priority: medium
depends: [P3-10]
adr: [0027, 0031, 0032]
---

## Acceptance

- [x] `doctor` checks client files and team servers
- [x] Secrets in the keychain of the system, bound to the address of the store
- [ ] Configuration moves between servers, extensions included; a file never widens access without a flag

## Notes

- Keychain (ADR-0027) and doctor, snippets, setup mode (ADR-0032) are done. Configuration import and export is still open.
- The real keychain round trip runs only with `KEYCHAIN_ROUNDTRIP=1`, which CI sets on macOS, Windows and Linux. It has
  not run yet: the machine this was written on has no keychain.
- Client formats are from documentation only: [clients](../../reference/clients.md).
