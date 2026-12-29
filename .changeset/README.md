# Changesets

Every pull request that changes the published `storeadmin-bridge` package adds a changeset:

```sh
pnpm changeset
```

See [docs/dev/releasing.md](../docs/dev/releasing.md).

Runtime dependency updates (Renovate merges them without a changeset) need none: the release workflow opens the version
pull request for them. Write one by hand only for a change to a transitive dependency that users should know about.
