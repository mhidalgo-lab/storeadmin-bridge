# Brief for the external security review

For an independent reviewer (task P11-02): what to review, how to run it, what is already known, and what the project would like back.

**Status: no reviewer has been chosen.** Version 1.0.0 waits for this review. The project's own audits do not replace it: they were
made by the side that wrote the code.

## What the product is

`storeadmin-bridge` is an MCP server that lets AI assistants read an Adobe Commerce, Magento Open Source or Mage-OS store. It is
unofficial and not affiliated with Adobe. It runs in three ways:

| Mode | Where | Holds secrets of |
|---|---|---|
| stdio | the computer of a person, started by their MCP client | that person |
| `serve` | Node or Docker with SQLite, behind a TLS proxy | a team: store credentials, sealed with a master key |
| Worker | Cloudflare Workers with D1 | the same as `serve` |

Reading is the default. Changes to a store are off until several switches are on, and a person approves each one. Extensions add
tools for modules of a store: manifests, which are data, and code extensions, which are not sandboxed. About 58,000 lines of
TypeScript without tests. The web framework is Hono, the protocol layer is the MCP TypeScript SDK.

Read first: the [threat model](../THREAT-MODEL.md), the hard rules in [AGENTS.md](../../AGENTS.md), and the decisions named below.

## Scope, in order of priority

| # | Area | Code | What must hold | Read |
|---|---|---|---|---|
| 1 | Isolation between people, workspaces and stores | `packages/auth/src/resolver.ts`, `packages/http-app/src` (`mcp.ts`, `registries.ts`, `tasks.ts`), `packages/core/src/query-cache.ts` | Nothing of one person's token, grant, cache or task gives another's data. A store limit holds for every tool | ADR-0016, 0017, 0025, 0030 |
| 2 | Changes to a store | `packages/core/src/writes`, `packages/http-app/src/writes.ts`, the approval pages in `packages/http-app/src/panel` | Nothing is sent without that person's approval of that exact request, and it is sent once | ADR-0023 |
| 3 | Extensions | `packages/core/src/extensions`, `packages/http-app/src/code.ts`, `packages/http-app/src/admin/extensions.ts` | A manifest reaches only the endpoints that its reviewer saw, never another host, and cannot do more than was accepted. A changed code extension pauses until it is accepted | ADR-0014, 0015, 0024 |
| 4 | OAuth 2.1 authorization server | `packages/auth/src/oauth`, `packages/http-app/src/oauth` | No token without the consent of the signed-in person. Codes work once. The fetch of client documents reaches only public `https` hosts | ADR-0020 |
| 5 | Secrets at rest | `packages/auth/src` (`seal.ts`, `keyring.ts`, `rotate.ts`), `packages/storage` | A copy of the database without the master key gives no store secret. A sealed secret cannot be moved to another row | ADR-0016 |
| 6 | Sign-in, sessions and the panel | `packages/auth/src/identity`, `packages/http-app/src/panel`, `packages/admin-ui` | Only invited people get in, roles hold, no CSRF or XSS | ADR-0019, 0022 |
| 7 | Text from a store | `packages/core/src/output` | It cannot leave its envelope or forge one. Customer data shows only where it is allowed | ADR-0009 |
| 8 | Outbound requests | `packages/core/src/outbound.ts`, and the exceptions of hard rule 7 | Credentials go only to their store. No redirect is followed | ADR-0004, 0029, 0032 |
| 9 | Configuration files | `packages/http-app/src/config-transfer` | An import does only what its plan showed | ADR-0031 |
| 10 | Worker and its setup | `apps/worker/src`, `scripts/cf-setup.ts`, `scripts/cf` | The same guarantees over several isolates. Setup destroys nothing it did not make | ADR-0018 |
| 11 | The command line and the keychain | `apps/cli/src` | No secret in output. A kept secret goes only to the store it was kept for | ADR-0027, 0032 |

Out of scope: Adobe Commerce and Magento themselves, modules of other people, Cloudflare, GitHub, the identity providers, the MCP
clients, and every real store. **Do not test against a store or server that is not yours.** All of the following runs on your own
computer with invented data.

## Setting up a target

Node 24 or later and pnpm. No account and no store is needed.

```sh
git clone https://github.com/mhidalgo-lab/storeadmin-bridge && cd storeadmin-bridge
pnpm install && pnpm build
pnpm e2e --serve
```

The last command starts the built server with a fake store and a fake identity provider on loopback, prints the addresses, and runs
until you stop it. Faster, to turn an idea into a failing test: `packages/http-app/test/isolation.test.ts` and `oauth-harness.ts`
build the same app in the process, and `packages/core/test/harness` has an invented shop. The Worker's tests run in workerd:
`pnpm exec vitest run --project worker`. A real store in Docker, if you want one: `dev/local-store/README.md`.

Please review a release tag and name it in the report.

## What was already done

- On every pull request: CodeQL (`security-extended`), a secret scan of the whole history, dependency audit and review, tests with
  hostile text over every tool, and tests of roles and isolation.
- Internal reviews, with what they found and what was done: the last task of each phase in [docs/tasks](../tasks), and
  [the one of the whole before 1.0](../tasks/phase-11/P11-01-threat-model-review.md).

## Known and accepted

The column "What remains" of the threat model. Most likely to be reported again:

- The operator of a server can read everything and change the log.
- A code extension is not contained. It is as trusted as the server itself.
- A stolen personal token works from any computer until it ends or is revoked.
- The name of a store is looked up once for the check and again for the connection.
- Text in the envelope can still persuade a model. The envelope marks it, no more.
- The store has no version check on most records, so a change of somebody else in between can be overwritten.

Worse than described there is a finding.

## Questions we would like answered most

1. Can a person with a store limit learn anything about another website: by errors, counts, pages, time, caches, tasks or extensions?
2. Can what is sent to a store differ from what the person approved?
3. Can a manifest do something that its review in the panel or in `extension check` does not show?
4. Can any order of OAuth requests, also at the same time, leave a live token that the person did not approve or believes revoked?
5. Can text from a store close or imitate the envelope in the eyes of a model?

## What we would like back

For each finding: its severity and why, the version and files, steps or a test that show it, and a fix if you have one. Also what
you looked at and found sound, and what you did not look at.

Send findings by [private vulnerability reporting](https://github.com/mhidalgo-lab/storeadmin-bridge/security/advisories/new), not as
public issues. You get an answer within 7 days. A finding is closed by a fix with a test, or by an ADR that accepts it. The report,
or a summary you agree with, is then published in this folder.
