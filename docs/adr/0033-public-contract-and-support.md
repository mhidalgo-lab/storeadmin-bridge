# ADR-0033: Public contract and support after 1.0

- Status: accepted
- Date: 2027-01-01

## Context

1.0.0 is a promise about what will not change under people: assistants that call tools, scripts that run commands, servers that
are upgraded, and, most of all here, extensions that other people wrote and installed. ADR-0005 asks for an ADR when a public
contract changes, but does not say what the contract is, how long an old name keeps working or which versions get fixes. The
owner set the windows on 2027-01-01. Phase 11 ships as 0.11.0; 1.0.0 waits for a security review by an outside person.

## Decision

### What 1.0 freezes

Within one major version nothing below is removed, renamed or narrowed. Additions are allowed.

| Surface | Frozen |
|---|---|
| MCP tools | names, packs, which packs are on by default, argument names, types, required arguments, accepted values and limits |
| Tool results | the field names of `structuredContent`, and the result metadata keys under `storeadmin-bridge/` |
| Errors | the codes of tools, of HTTP and of the admin API (codes are only added) |
| Prompts and resources | prompt names and argument names; resource addresses |
| Environment variables | names of stdio, `serve`, `admin` and the Worker, and the values they accept |
| CLI | commands, subcommands, flags, the values a flag accepts, `--json` output (it is the admin API's) |
| Admin API | `/admin/api/v1` routes, request fields, response fields |
| HTTP for MCP clients | the workspace address `/w/<workspace>/mcp`, `/healthz`, the OAuth endpoints and scopes |
| Files | `SAB_CONFIG` keys; the configuration export format: a newer release reads every earlier format version |
| Extensions | the manifest and code extension formats, below |
| Database | the upgrade path, below |
| Claude Code plugin | its name, the name of its MCP server (`storeadmin`, part of permission rules), settings, commands and skills |
| Tokens | device and admin tokens that were issued keep working after an upgrade, until they expire or are revoked |
| CLI exit codes | 0 means success and any other value does not |
| Docker image | user 65532, volume `/data`, the entrypoint (arguments replace `stdio`), the tags `X.Y.Z`, `X.Y` and `latest` |

### Extension formats

An extension is written once and installed in servers that its author never sees. Installed versions are **pinned by a digest**:
a change in how a manifest or a declaration is read, or turned into the text the digest is made of, would pause or break
installs. So the digest is part of the contract.

#### Manifests, `storeadmin-bridge/v1` (ADR-0014)

A manifest that a release of major 1 accepts, with every later release of that major:

- is still accepted, except as under "Breaking changes";
- has the same digest, byte for byte. A `#sha256:` pin and a version installed on a team server stay good;
- has the same served tool names, and the same arguments: names, types, which are required, accepted values and limits;
- means the same: the same requests to the store, the same fields shown, the same ones hidden as personal data or for a person
  limited to some stores, and for a write the same method, path and body keys.

**New keys** come in minor releases, as new optional keys or new values of a fixed list. Leaving them out means what it meant
before, and the digest of a manifest without them is unchanged. **An older server refuses a manifest that uses them**, whole,
because unknown keys are refused: a local server does not start, and a team server does not install it. One already installed
is left out if the server is moved back to a release that does not know its keys. A manifest cannot name the release it needs:
an author who uses a new key has to say it next to the file.

**`v2`** comes only when a change is needed that `v1` cannot take without breaking a manifest. The release that brings it reads
both. `v1` is then deprecated under the rule below, and reading it stops only in a new major. A `v2` file has another digest, so
whoever installs it reviews it again.

Two things around a manifest can change in a minor release, and with them a manifest that was accepted can stop being usable:

- **Names.** Every built-in tool name starts with `add`, `compare`, `create`, `diagnose`, `generate`, `get`, `list`, `report`,
  `search`, `update`, or is `whoami`, and new ones keep to that list. A served name starts with the extension id, so an id that
  does not start with one of these words never clashes with a tool. A new built-in **pack** could have the same name as an id,
  and an extension may not: an id with a prefix of your own, such as `acme-warranty`, makes that unlikely.
- **Size.** All tool definitions together may take 60,000 characters. That limit does not go down, but built-in packs and
  descriptions may grow, and a connection with many of both on could then pass it and not start.

Warnings of `extension check` may be added at any time: a warning refuses nothing. The text, layout and descriptions that the
server adds to a tool, such as those of `connection` and `limit`, may change.

#### Code extensions, `storeadmin-bridge/code-v1` and `storeadmin-bridge/sdk` (ADR-0024)

- The declaration follows the rules above: accepted, same digest (it covers the declaration without its version, not the code),
  same tool names and arguments, new keys only optional, refused by an older server. So a deployment with an unchanged
  declaration pauses no workspace after an upgrade.
- No exported name of the SDK is removed or renamed, and no type of it narrows what an author may write or changes what a
  function gets. A module that type checks against one 1.x type checks against every later one. The exception is code that
  implements `Store` or another type the server hands over, such as a stand-in in a test: members may be added.
- `store` behaves the same: what `read` returns, what counts as a request, what is hidden, and what a function may return.
- `code-v2` follows the rule of `v2`.

A module written against a newer SDK runs on an older server only as far as it uses what that server has: a new key of the
declaration is refused at start, and a new member of `store` is missing when the function runs. ADR-0024 says that an extension
built with one version runs in a server of another; read it with this limit.

The tests file of `extension test` is part of these formats: its keys stay, and new ones are optional.

### Database upgrade path

Migrations are forward only and all of them are kept. A server upgrades a database written by any earlier release, in one step.
It refuses a database written by a newer one. Going back means restoring a backup. The table layout is not a contract.

### What 1.0 does not freeze

- Descriptions, titles, instructions, and the wording and layout of the text a model reads.
- Log text, the human-readable output of commands, and the pages of the panel.
- **Experimental features**, which can change or go in any release:
  - changes to a store with approval (ADR-0023), which the panel calls experimental where they are switched on: the approval
    flow, its preview, the write tools and their settings. The `write` keys of both extension formats are **not** experimental:
    they stay accepted with the same digest;
  - support for Adobe Commerce as a Cloud Service (ADR-0022), and with it its settings and credential kinds;
  - MCP Tasks (ADR-0030).
- The `@storeadmin-bridge/*` workspace packages. They are not published; only the `storeadmin-bridge` package is.
- The database table layout, and how many upstream requests a tool needs (its declared cost).
- How an MCP client entry or the plugin starts the server: the command and its arguments, and what `config` prints.
- Which versions of Adobe Commerce, Magento Open Source and Mage-OS, and which MCP protocol versions, are supported.
- Which non-zero exit code a command ends with.
- That sign-ins of the panel, OAuth tokens of apps and keychain entries survive an upgrade: no test holds that for every
  earlier release. An upgrade may ask to sign in or store a secret again, and the changelog says so.
- The minimum Node.js version. It may rise in a minor release, with a changelog entry, and only past a version that Node.js
  itself no longer supports.
- Telemetry metric, span and attribute names. They may change in a minor release, with a changelog entry.

### Breaking changes

A change is breaking when something that worked stops working or means something else: a removed or renamed name; a new required
argument; a value, range or length no longer accepted; a result field removed or changed in type or meaning; a changed default
that widens access or changes what is returned; an error code that changes; a manifest or declaration that is refused or gets
another digest. Breaking changes ship only in a new major version, with one exception.

**Exception.** When a security fix, or an API that Adobe removes, cannot keep the old behaviour, the change may ship in a minor
or patch release. It is as narrow as possible, and comes with an ADR and a clear changelog entry. The deprecation window does
not apply to it.

This includes the checks on extensions: a path, field name or text that turns out to be unsafe may be refused. An author or
owner learns it from the changelog entry, which starts with `Security:` and names the format and what is now refused, and from
the server itself:

- `extension check` of the new version says where the manifest is refused. Run it before an upgrade.
- A local server does not start, and names the extension.
- A team server leaves an installed **manifest** out: its tools are gone, the panel says that the server cannot load the
  version that is on, and the log has `extension left out`.
- A refused **code extension** is part of the deployment: `serve` does not start, and the Worker does not start either, so it
  answers no request. Check it with the new version before you deploy.

### Deprecation

A name or format that will go away keeps working for **at least one minor release and at least 3 months** after the release that
announces it, whichever ends later. It is then removed only in a new major version.

To deprecate: an ADR; a changeset whose text starts with `Deprecated:` and names the replacement and the earliest removal date; a
row in [the support policy](../reference/support.md#deprecations); and, for a setting a person writes, a warning
(`DEPRECATED_SETTINGS` for `doctor --clients`, and a line on stderr where the server reads it). The line in `contract.txt` stays
until the removal.

### Support

From 1.0.0: the latest minor of the current major gets every fix. The previous major gets security fixes for 6 months after the
next major is released. Below 1.0 only the latest release is supported.

A backport is made on a `release/x.y` branch. This repository's release workflow starts by itself on `main` only, so there it is
run by hand on that branch. The shared workflow it calls publishes such a version under the npm tag `release-x.y` and refuses
`latest` outside `main`, and it does not move the image tag `latest`. No backport has been released from this repository, so
this is not shown to work here.

### The guard

`docs/reference/contract.txt` lists the contract one line per item, built from the registries in the code.
`apps/cli/test/contract.test.ts` fails when the code and the file differ and says that a removal or a narrowing needs an ADR and
a changeset. Some narrowings only add a line: a new reserved argument, a new required member of an SDK interface, or a list
of values where any text was accepted. The person who records them reads the added lines for that.
It runs with `pnpm test`, so in CI and before every release. Before 1.0 it keeps the same discipline: the file
changes on purpose. The command that records a change is `UPDATE_CONTRACT=1 pnpm vitest run --project cli contract.test extension-compat`.

`apps/cli/test/extension-compat.test.ts` guards the extension formats. `apps/cli/test/compat/` holds manifests and code
extensions frozen as they are: the three bundled ones and the example of today, and one of each that uses every key and every
choice of its format. Each must be accepted, have the recorded digest, tool names and arguments, and pass its tests file. The code
ones are also type checked against the SDK. A new key fails the test until a **new** file uses it. The files and their records
are never edited; the update command only records new files. `contract.txt` lists the files, so removing one shows there.
Changing or removing one needs an ADR.

The guard does not see the following; reviews cover them:

- the field names of `structuredContent`, and what is inside the result metadata;
- rules written as code and not declared in a schema: refusals of paths, secret-like names and personal data, name patterns,
  cross-field rules. A frozen extension catches a tightening only when it hits it;
- what a frozen extension does beyond the cases of its tests file, and TypeScript types that no frozen module uses. A changed
  line of the SDK shows in `contract.txt`, and a person decides whether it breaks an author;
- defaults applied in code, and the defaults and accepted values of environment variables, CLI flags and `SAB_CONFIG` keys;
- admin API response fields, and HTTP paths, parameters and scopes outside `/admin/api/v1`;
- which arguments of `extension init` and `extension check` are positional;
- what the plugin's commands and skills contain, Docker image tags and platforms, and `--json` output.

## Consequences

- Renaming becomes expensive, so names are settled before 1.0.
- Adding a tool, argument or setting changes `contract.txt`. A new pack also changes the limit of the `packs` fields there, which
  shows as a removed and an added line although it only widens.
- The YAML library and the way the digest text is written cannot change in a way that alters what a manifest reads as.
