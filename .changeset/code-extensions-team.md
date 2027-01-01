---
"storeadmin-bridge": minor
---

Code extensions on the team server and on Cloudflare. `serve` loads them from `SAB_CODE_EXTENSIONS`, and
`pnpm cf:setup --code-extensions` compiles them into the Worker. A new declaration pauses an extension in a workspace until an
admin accepts it. Their code is not contained: it has all the rights of the server.
