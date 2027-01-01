# Support, versions and deprecation

The policy for people who use storeadmin-bridge or write extensions for it. The full rules and the reasons are in
[ADR-0033](../adr/0033-public-contract-and-support.md). Unofficial and not affiliated with Adobe.

## Today (below 1.0)

- Only the latest release is supported. Fixes, security fixes included, ship in a new release.
- A minor version can change names or behaviour. The changelog says so. Pin an exact version if that matters.
- 1.0.0 has no date. It waits for a security review by an outside person.

## From 1.0.0

Nothing in this section applies before 1.0.0.

| Release line | Gets |
|---|---|
| Latest minor of the current major | every fix |
| Previous major | security fixes for 6 months after the next major is released |
| Anything older | nothing: upgrade |

Versions follow semantic versioning. Within one major, nothing below is removed, renamed or narrowed:

- tool names, their arguments and accepted values, result field names and error codes;
- prompt and resource names;
- environment variables, CLI commands and flags, `SAB_CONFIG` keys;
- the admin API, the OAuth endpoints and scopes, the workspace address, the configuration export format;
- the Claude Code plugin's MCP server name (`storeadmin`), settings, commands and skills;
- device and admin tokens that were issued, which keep working until they expire or are revoked;
- exit code 0 for success, and another value otherwise;
- the Docker image's user, volume, entrypoint and tag scheme.

A database written by any earlier release is upgraded in place by a newer server. It is never downgraded: to go back, restore
the backup you took before the upgrade ([self-hosting](../guide/self-hosting.md#11-backup-and-upgrade)).

Not covered: descriptions and other text written for the model, log text, the human-readable output of commands, the panel's
pages, internal packages, how a client entry or the plugin starts the server, which store and MCP protocol versions are
supported, which non-zero exit code a command ends with, whether panel sign-ins, app (OAuth) tokens and keychain entries survive
an upgrade, the minimum Node.js version (it rises only past a version Node.js no longer supports), telemetry
names, and **experimental features**, which can change or go in any release:

- changes to a store with approval (the `write` keys of extension files are kept);
- Adobe Commerce as a Cloud Service;
- MCP Tasks.

**Exception.** When a security fix, or an API that Adobe removes, cannot keep the old behaviour, the change may ship in a minor
or patch release. It is as narrow as possible, with an ADR and a clear changelog entry.

## Extensions you wrote or installed

A manifest (`storeadmin-bridge/v1`) or code extension (`storeadmin-bridge/code-v1`) that a 1.x release accepts, in every later
1.x release:

- is still accepted and **keeps its digest**, so pins and installed versions stay good;
- keeps its tool names, arguments and meaning;
- for code, its module still type checks against `storeadmin-bridge/sdk` (a test stand-in for `store` may need new members).

Two things can still make an accepted extension unusable in a minor release: a new built-in pack with the same name as its id
(use a prefix of your own), and built-in tools growing until all tool definitions together pass 60,000 characters.

New optional keys come in minor releases. An older server refuses an extension that uses one, so say which release yours needs.
A `v2` format would be read next to `v1`, and `v1` would go only in a new major.

A security fix may refuse something that was accepted. The changelog entry starts with `Security:`. Before an upgrade, run the
new version's check on your files:

```sh
npm install -g storeadmin-bridge@latest
storeadmin-bridge extension check ./acme.yaml
```

For a code extension add `--run-code`. A local server that cannot use an extension does not start. A team server leaves an
installed manifest out, and the panel says so; a code extension that is refused stops `serve` and the Worker from starting.

## Deprecations

A deprecated name keeps working for at least one minor release and at least 3 months after the release that announces it. It is
removed only in a new major. The changelog entry starts with `Deprecated:` and names the replacement.

| Deprecated | Announced in | Use instead | Earliest removal |
|---|---|---|---|
| none | | | |

## Getting help

- A security problem: [report it privately](https://github.com/mhidalgo-lab/storeadmin-bridge/security/advisories/new)
  ([SECURITY.md](../../SECURITY.md)).
- A bug or a question: an issue on GitHub. This is a volunteer open-source project with no promise of a response time, apart
  from what SECURITY.md says.
