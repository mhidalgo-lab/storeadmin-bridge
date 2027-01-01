# Contributing

Read [AGENTS.md](AGENTS.md) first: its hard rules apply to every change.

## Setup

Node 24 or newer and pnpm (the version in `package.json`).

```sh
pnpm install
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

No store is needed for the tests.

## Pull requests

- One topic per pull request, with tests and a Conventional Commit title.
- Add a changeset (`pnpm changeset`) for anything users of the npm package would notice.
- `docs/reference/contract.txt` records the public contract: record a change with `UPDATE_CONTRACT=1 pnpm vitest run
  --project cli contract.test extension-compat`; a removal or a narrowing (also one that only adds a line) needs an ADR ([ADR-0033](docs/adr/0033-public-contract-and-support.md)).
- Sign off every commit (`git commit -s`), certifying the [Developer Certificate of Origin
  1.1](https://developercertificate.org/). CI checks it.

## No third-party material

Do not add names, URLs, identifiers, data, screenshots or documents of any employer, client, store or private project,
even as examples. Put private terms in `.denylist.local` (gitignored, one per line): the pre-commit hook and `pnpm lint`
refuse files that contain them.

Never paste a credential or store data in an issue. Report vulnerabilities as [SECURITY.md](SECURITY.md) says.
