# ADR-0001: Seed from mirakl-bridge; no shared platform package yet

- Status: accepted (2026-12-29)
- Date: 2026-12-29

## Context

`mirakl-bridge` is the newest bridge and also talks to a REST API with named connections and roles. Its storage, auth,
HTTP app and admin UI packages are about 27,800 lines of source. `livesearch-bridge` has about 32,300 in the same four
packages. This would be a fifth copy, so a security fix would be made five times. But most files in Mirakl's auth
(24 of 35) and HTTP packages (50 of 57) mention Mirakl or shops, so extracting them is a project of its own.

## Decision

A new, independent repository whose first commit contains the reusable parts of `mirakl-bridge`. It is not a fork, and
nothing links the two afterwards.

| Taken from mirakl-bridge and adapted | Written new |
|---|---|
| MCP server shell, output envelope, budgets, errors | Commerce REST and GraphQL client, credentials, store scope |
| Storage (SQLite, D1), secret encryption, device tokens | All tools and packs |
| HTTP server, OAuth, admin panel, audit log | The extension system and its switches, screens and storage |
| Worker host, Docker image, CI, test and release scripts | Fake store and fixtures |

- Phase 1 takes only what stdio needs. The team parts come in when phases 3 to 6 start, from the then newest version.
- The source commit of each import is recorded below.
- While porting, keep domain words out of the storage, auth, HTTP and admin packages.
- After phase 6, decide whether those packages become a shared `bridge-kit`. Only then is there a clean copy to
  extract, and a real list of what differs.

## Alternatives

- **Extract the kit first.** Fixes the duplication, but delays this server and risks four released ones.
- **Contribute to an existing project.** None found has a multi-store team server; it would be a rewrite of theirs.
- **Write everything again.** Nothing inherited, but it repeats solved security and platform work.

## Imports

| Date | Task | Source commit of mirakl-bridge | What |
|---|---|---|---|
| 2026-12-29 | P0-02 | `49ad3947b11ffc9fc65dbf13670f202bf33e5f6e` | Core shell (output, errors, redaction, limits, paging), checks, CI, image, general ADRs |
| 2026-12-30 | P3-01 | `8cca4db` (shape of `v0.3.0`) | Storage, sealing, tokens, HTTP app, `serve`, admin CLI, shared limits |
| 2026-12-30 | P5-01 | `f3a74c0` | Identity providers, sessions, panel views and routes, browser tests |
| 2026-12-31 | P6-01 | `f3a74c0` | OAuth: primitives, storage, routes, consent and apps screens |
| 2026-12-31 | P7-08 | `f3a74c0` | Shape of the prompts and of the evals with a model; texts and code are new |
