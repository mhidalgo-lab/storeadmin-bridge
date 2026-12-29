# Releasing

The whole process is the shared workflow of [bridge-release](https://github.com/mhidalgo-lab/bridge-release);
`.github/workflows/release.yml` only calls it, pinned by commit. Read that repository's documentation for the steps.

**Publishing is off** until the repository variable `SAB_RELEASE_ENABLED` is `true` (task P1-06).

What this repository provides:

| Needed by the workflow | Where |
|---|---|
| The package | `apps/cli`, with its version and changelog |
| MCP Registry entry | `server.json`, description of at most 100 characters |
| Version pull request | `pnpm version-packages` (changesets, then `scripts/release.ts sync-version`) |
| Checks before publishing | `pnpm release:check` and `pnpm smoke:docker --image <tag>` |
| Image | `docker/Dockerfile`: builds on `$BUILDPLATFORM`, only copies files in the last stage |

Settings only the owner can make, before the first release:

- [ ] GitHub environment `release`: a required reviewer, limited to `main` and `release/*`
- [ ] Actions may create pull requests (for the version pull request)
- [ ] npm trusted publisher: this repository, `release.yml`, environment `release`; staged publishing only, tokens
  disallowed
- [ ] GHCR package public, and writable by this repository's Actions
