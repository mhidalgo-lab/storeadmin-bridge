# AGENTS.md

Rules for anyone changing this repository, human or coding agent. They hold unless an ADR in `docs/adr/` changes them.

## Map

| Path | What |
|---|---|
| `packages/core` | Everything domain and MCP: tools, registry, output contract, errors, limits. **Web runtime only.** |
| `packages/storage`, `packages/auth`, `packages/http-app` | The team server: records, secrets and tokens, the HTTP app (ADR-0016). **Web runtime only.** |
| `packages/storage-sqlite` | The SQLite driver, for Node. |
| `packages/storage-d1`, `apps/worker` | The D1 driver and the Cloudflare Worker (ADR-0018). **Web runtime only.** `pnpm cf:setup` deploys it. |
| `apps/cli` | `storeadmin-bridge`, the published npm package. Bundles core. Node only code goes here. |
| `plugins/storeadmin-bridge` | The Claude Code plugin: server entry, commands and skills. |
| `examples/` | Reference code extensions (ADR-0024). Not part of the package. |
| `docker/` | The container image (distroless, non-root). |
| `scripts/` | Repository checks, version sync, smoke tests, routing questions (`evals/`). |
| `dev/local-store` | A throwaway local store in Docker, for spikes and manual checks. |
| `docs/` | Roadmap, ADRs, research, lessons, task files. |

What exists and what comes next: `docs/ROADMAP.md`. Parts of the code were imported from another bridge (ADR-0001).

## Commands

```sh
pnpm install
pnpm lint          # biome + runtime imports + SPDX + leftover names + denylist + workflows + version sync
pnpm typecheck
pnpm test
pnpm eval:router   # do the tool descriptions still match the questions people ask
pnpm eval:llm      # the same with a real model, by hand: it uses your plan (docs/dev/evals.md)
pnpm build && pnpm smoke:stdio && pnpm check:package && pnpm check:guide
pnpm smoke:docker  # builds the image and tests it (skips without Docker locally; CI never skips)
```

## Hard rules

1. **Core is web-only** (ADR-0007). No `node:*`, `process`, `Buffer` or `require` in `packages/core/src`.
2. **Typed operations only** (ADR-0004). No tool takes a raw path, URL, query string or GraphQL document.
3. **A person approves every write** (ADR-0023). A write tool only plans: made with `defineStoreWriteTool`, it returns the exact
   request and all that changes. `writes/runner.ts` alone has it sent, once, after an approval that no argument can give. Off by
   default at every level. Only the operations of the ADR exist.
4. **No module-level request state.** Everything a call needs arrives in its frozen `ToolContext`.
5. **No secrets as tool arguments**, one-time codes included. The registry refuses secret-like names. Never log or echo
   a secret: wrap it in `Secret`.
6. **stdout is the protocol.** Logs go to stderr through the redacting logger.
7. **Outbound requests only through `outbound.ts`**, only to configured stores. No redirects followed; responses capped
   before parsing. Six more paths exist: the remote admin commands, to `SAB_ADMIN_URL`
   (`apps/cli/src/admin`, ADR-0016); `doctor --server`, to the address the person
   types (`apps/cli/src/checks/server.ts`, ADR-0032); sign-in, to the hosts of the enabled identity providers only
   (`packages/auth/src/identity/http.ts`, ADR-0019), the documents that describe OAuth clients
   (`packages/auth/src/oauth/client-fetch.ts`, ADR-0020),
   Adobe's token address, which is fixed (`packages/core/src/commerce/ims.ts`, ADR-0022), and telemetry, to the
   configured endpoint only and off by default (`packages/core/src/telemetry/exporter.ts`, ADR-0029).
8. **Every upstream string goes inside the envelope** (ADR-0009). Use `shapeResult`.
9. **Declared cost is a ceiling** (ADR-0010): the most upstream requests one call makes, retries excluded. For a write: what
   it plans with, the write, and what it reads back.
10. **Every tool declares its `storeScope`** (ADR-0003), so a person limited to some stores never sees another one.
11. **No third-party references.** No names, URLs, identifiers, data or documents of any client, company or private
    project, in code, fixtures, docs or commit messages. `scripts/check-denylist.ts` checks against a private list.
    Public modules may be named.
12. **Unofficial.** Every public surface says the project is not affiliated with Adobe (ADR-0002).

## Adding a tool

1. An operation with `defineOperation`, then `defineStoreTool` in the pack's file under `packages/core/src/tools`.
2. Its endpoint in the invented shop (`packages/core/test/harness/shop.ts`) and a call in `tools.test.ts`: the tests on
   cost, hostile text and customer data then cover it.
3. At least two questions in `scripts/evals/dataset.json`, written the way people ask.

### A tool that changes something

`defineWriteOperation` with a strict body, then `defineStoreWriteTool` in a `...-writes` pack, and its permission in `WRITE_ACCESS`.
Nothing in `plan` may depend on time or chance, because it runs again before sending. Label everything the store changes along
with it. Give a box of its own (`confirmations`) to e-mail, to what cannot be undone, and to what a person could miss. Try it on
both local stores and note what the platform does in `docs/RESEARCH.md`. Tests: `packages/core/test/harness/writes.ts`.

## Conventions

- A change to a hard rule or a public contract (tool names, arguments, output, error codes, environment names) needs an
  ADR (ADR-0005). Work is tracked in `docs/tasks/`.
- Commits: Conventional Commits, signed off (`git commit -s`). Add a changeset (`pnpm changeset`) for any change a user
  of the npm package would notice.
- Every source file starts with `// SPDX-License-Identifier: Apache-2.0`.
