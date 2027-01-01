---
id: P10-01
title: Extension SDK: a TypeScript package exporting tools
status: done
priority: high
depends: [P9-06]
adr: [0024]
---

## Acceptance

- [x] `storeadmin-bridge/sdk` with types; a declaration is checked by the rules of a manifest
- [x] Limits, fields, customer data and the envelope hold whatever the function returns
- [x] Writes go through the approval pipeline, and the server makes the preview from the request
- [x] `extension check` and `extension test` with `--run-code`
- [x] A reference extension, and a guide that starts with what code may do

## Notes

- `packages/core/src/extensions/code/` holds it; `sdk.ts` there is the public contract and imports nothing.
- The reference is `examples/out-of-stock`. It was tried on the local Mage-OS: the read, and the write with the approval
  pipeline on the check product, whose stock and status were restored.
- A write has no read back, so a code extension cannot show the state after the change.
- `pnpm check:package` installs the tarball, type checks a consumer and runs its cases, with and without `node_modules`.
