---
id: P0-03
title: Release pipeline on bridge-release
status: doing
priority: high
depends: [P0-02]
adr: []
---

The workflow is reused unchanged. The four existing bridges pin v0.2.0 (`2658dc8`).

## Acceptance

- [x] `release.yml` calls `mhidalgo-lab/bridge-release/.github/workflows/release.yml`, pinned by commit, with
  `package: storeadmin-bridge` and `enabled: ${{ vars.SAB_RELEASE_ENABLED == 'true' }}`
- [x] Package in `apps/cli` with the repository's name; `server.json` at the root, description at most 100 characters
- [x] Scripts `version-packages`, `release:check` and `smoke:docker --image <tag>` work
- [x] Dockerfile builds on `$BUILDPLATFORM` and only copies files in its last stage
- [x] Environment `release` with a reviewer, limited to `main` and `release/*`
- [ ] npm trusted publisher for `release.yml` and `release`, staged publishing only, tokens disallowed
- [ ] GHCR package public and writable by the repository's Actions
- [x] Pull requests run `build.yml`; publishing stays off until P1-06
