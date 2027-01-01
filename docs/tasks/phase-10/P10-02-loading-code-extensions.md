---
id: P10-02
title: Loading: listed at start-up on Node, compiled in on Workers
status: done
priority: high
depends: [P10-01]
adr: [0024]
---

## Acceptance

- [x] stdio and `serve`: files and package names, loaded once; a wrong one stops the start
- [x] Workers: `cf:setup` compiles them in
- [x] Team server: workspace, grant and write switches as for manifests; nobody can upload code
- [x] Another declaration pauses the extension in a workspace until an admin accepts it

## Notes

- stdio takes files and package names. `serve` takes full paths of files (`SAB_CODE_EXTENSIONS`): it reads no configuration file.
- Team server: `packages/http-app/src/code.ts` and `admin/code.ts`, migration for `kind`. What was settled is in ADR-0024.
- Workers: `scripts/cf/code.ts` writes `apps/worker/code-extensions.generated.ts`; `apps/worker/test/code-extensions.test.ts` runs
  such a bundle in workerd.
- Not checked: a deployment to a real Cloudflare account (only `wrangler deploy --dry-run`), and what Workers logs when an
  extension leaves a promise rejected.
- After review: a start records all or nothing with one query when nothing is new, names stay taken while paused, and
  `cf:setup` checks every existing database. Tests in `code-deployments.test.ts`, `serve-code.test.ts` and `cf-setup.test.ts`.
