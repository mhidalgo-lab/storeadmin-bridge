## What changed and why

<!-- One task per pull request: link its file in docs/tasks. -->

## Checklist

- [ ] The task file and its acceptance criteria are up to date
- [ ] Tests added or updated: for a tool, also hostile text and customer data (AGENTS.md, "Adding a tool")
- [ ] `pnpm lint && pnpm typecheck && pnpm test` pass
- [ ] Documentation of what changed is updated
- [ ] No credentials, store addresses or real store data in code, fixtures, logs or screenshots
- [ ] Changeset added if a user of the npm package would notice the change
- [ ] Conventional Commits, each one signed off (`git commit -s`)
