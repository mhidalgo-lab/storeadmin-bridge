# Releasing

The whole process is the shared workflow of [bridge-release](https://github.com/mhidalgo-lab/bridge-release);
`.github/workflows/release.yml` only calls it, pinned by commit. Read that repository's documentation for the steps.

Publishing needs the repository variable `SAB_RELEASE_ENABLED` to be `true`. It has been since 0.1.0.

The workflow keeps the version pull request up to date. Its checks wait for a person, because a bot opened it: until then GitHub shows
it as blocked. Choose **Approve and run workflows** on it, and merge it once they pass.

To check the provenance of a release, name the repository of the workflow that signed it:

```sh
gh attestation verify storeadmin-bridge-<version>.tgz --repo mhidalgo-lab/storeadmin-bridge --signer-repo mhidalgo-lab/bridge-release
```

What this repository provides:

| Needed by the workflow | Where |
|---|---|
| The package | `apps/cli`, with its version and changelog |
| MCP Registry entry | `server.json`, description of at most 100 characters |
| Version pull request | `pnpm version-packages` (changesets, then `scripts/release.ts sync-version`) |
| Checks before publishing | `pnpm release:check` and `pnpm smoke:docker --image <tag>` |
| Image | `docker/Dockerfile`: builds on `$BUILDPLATFORM`, only copies files in the last stage |

Settings only the owner can make. Ticked: seen to be set on 2027-01-01.

- [x] GitHub environment `release`: a required reviewer, limited to `main` and `release/*`
- [x] Actions may create pull requests (for the version pull request)
- [ ] npm trusted publisher: this repository, `release.yml`, environment `release`; staged publishing only, tokens
  disallowed
- [x] GHCR package public, and writable by this repository's Actions
