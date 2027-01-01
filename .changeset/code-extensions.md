---
'storeadmin-bridge': minor
---

Code extensions (ADR-0024): name a TypeScript or JavaScript module in `code_extensions`, or by its full path in `SAB_CODE_EXTENSIONS`, and its tools run in the stdio server. Write it with `storeadmin-bridge/sdk`. A person still approves every change. The code is not sandboxed: it can do everything the server can. `extension check` and `extension test` take a module with `--run-code`.
