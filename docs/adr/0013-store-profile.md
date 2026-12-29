# ADR-0013: Store profile: which APIs a connected store has

- Status: accepted (2026-12-29)
- Date: 2026-12-29

## Context

Stores differ in product (Magento Open Source, Adobe Commerce, Mage-OS), version, installed modules and in what the
credential may read. An agent should see the version and only the tools that can work, and a store upgrade should not
need work on our side.

Measured on local stores (RESEARCH.md):

| Signal | Says | Limits |
|---|---|---|
| `GET /magento_version` | Product, major and minor version, edition. No login | No patch level. Did not change when a module was turned off |
| `GET /rest/V1/modules` | Every enabled module | Names only |
| `GET /rest/all/schema?services=all` | Every path this credential may use, with fields | Some modules do not describe their answers |

## Decision

The server keeps a **profile** per connection: product, version, edition, modules, and the GET paths the credential may
use. It is built from the three calls above, never configured by hand.

**Tools follow paths, not versions.** Every operation names its path. A tool is offered when the profile has all the
paths it needs. No table of "which version has what" is kept: it would be wrong for stores with modules, patches or
limited credentials. The version is shown to people and agents, and does not decide anything.

**When it is refreshed**

1. On first use of a connection.
2. When it is older than a day (configurable), in the background of a normal call. First the version and the module
   list are read. The schema is read only if one of them changed, and at least once a week, because permissions can
   change alone.
3. When a store answers "Request does not match any route" to an operation the profile lists, at most once in 10
   minutes. The store was changed since the last look.
4. On request: `whoami` with `refresh: true`, a command, and a button in the panel.

**What happens after a change**

- Tools we already have, built in or from an installed extension, appear or disappear by themselves. Over HTTP this is
  true from the next request; over stdio the client is told that its tool list changed.
- New paths that no tool covers are **reported, never turned into tools**. `whoami` and the panel list modules that have
  readable paths and no extension, and `extension init --from-store` drafts one. A person reviews it (ADR-0003).
- `whoami` shows the version, the time of the last look, what changed, and why a tool is missing: not in this store, not
  permitted, or switched off.

**When the profile cannot be read** (blocked by a firewall, old version), the state is "unknown". Built-in tools are
offered anyway, and a missing path becomes a clear error in the call.

**As built in phase 1**

- The profile also says whether GraphQL is open, and it is kept between sessions in a file of the user's account (mode
  0600), tied to the address and the credential. It holds no secret and no store data.
- Without a version the product is still named from the modules. A source that fails keeps its last value while the
  rest of the store looks the same.
- `whoami` gives numbers of modules and endpoints, not names. Listing modules that have endpoints but no extension comes
  with extensions, in phase 2.

## Consequences

- An upgrade needs no action for tools that exist. Tools for new features still come from a release or an extension.
- The first call on a connection costs up to four more requests, in the background, outside the tool's own budget.
- The profile depends on the credential. On a team server it is stored per connection, and holds no store data.
- The module list tells an attacker what a store runs. Only its owner and the panel's admins see it in full; `whoami`
  names only modules that have an extension or could have one.

## Alternatives

- **Turn every path into a tool.** Nothing to maintain, but hundreds of tools with no useful description, no
  personal-data rules, and new endpoints exposed without a review.
- **A version table.** See above.
- **Read the schema on every start.** Simple, but 0.7 MB or more for each stdio session.
