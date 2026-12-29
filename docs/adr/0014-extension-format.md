# ADR-0014: Extension manifest, version 1

- Status: accepted (2026-12-29)
- Date: 2026-12-29

## Context

ADR-0003 chose manifests: data, never code. The sketch there was tried on three real modules (P0-05, P0-06). They
needed more than it had: lists filtered through path segments, answers that are JSON inside a string, rows keyed by
name, ids that need a label, and a GraphQL query.

## Decision

The format is `storeadmin-bridge/v1`, defined by `packages/core/src/extensions/manifest.ts` and described in
[the reference](../reference/extensions.md). Its JSON Schema, for editors, is generated from the same code.

- **Arguments are derived**, never listed: from path parameters, declared search fields and paging. A manifest cannot
  promise an argument that does nothing.
- **Unknown keys are refused**, so a typing mistake or a newer format never passes unnoticed.
- **Every operation must be used** by a tool or a lookup, so a reviewer sees everything it can reach.
- **`storeScope` is required** on every tool.
- **GraphQL** takes one query with variables. No strings, directives, fragments, introspection or mutations.
- Only `GET` in REST. Writes need a new decision in phase 9.

- **Query-string parameters** (added 2026-12-29, before any release): a parameter that is not in the path has `in: query`,
  and may be `optional`. Many custom endpoints take their arguments this way.

Changed from the sketch: `requires` names modules and only suggests an extension, since the store's paths decide
(ADR-0013). `from` and `to` became `gteq` and `lteq`, the store's own names. Per-project `settings` are left out: none
of the three modules needed one.

### Threats

An owner installs an extension after reading it. These controls are for a manifest that is careless, or that hides
something from that reading. "Format" is checked today by `parseManifest`; "server" is a requirement for phase 2.

| Threat | Control | Where |
|---|---|---|
| Sends data or credentials to another host | Only `/V1/...` templates on the project's own store. No host, header or credential key exists | Format |
| Leaves the API through a path argument (`../`, `?`, `%2F`) | Fixed segments are plain names; argument values are encoded as one segment, and `.` and `..` refused | Format, server |
| Changes data | `GET` and a single GraphQL `query` only | Format |
| A `GET` that has a side effect | Cannot be detected. The owner sees every path before installing | Person |
| Reads tokens or access settings | Token, two-factor, integration and payment-setup paths refused | Format |
| Shows secrets | Secret-looking field and argument names refused; only declared fields are shown | Format, server |
| Shows personal data unannounced | `personalData` hidden by default; likely names that are not marked give a warning | Format, server |
| Instructions to the model in a description | Hidden characters and envelope markers refused. Visible text needs the owner's reading | Format, person |
| Replaces a built-in tool | The served name always starts with the extension id; ids are unique, clashing names refused | Format, server |
| Shows another store's data | `storeScope` required and checked against the operation; `global` gives a warning | Format, server |
| Fills the model's context | At most 20 tools and 600 characters per description; tool-list budget per project | Format, server |
| Overloads the store | Page size capped by the server, whatever the store accepts; same budgets as built-in tools | Server |
| Swapped after review | Versions identified by a digest and pinned per project | Server |
| Oversized or hostile YAML | Size limit; aliases and custom tags refused before `parseManifest` | Server |

## Consequences

- A change that breaks an existing manifest needs `v2`. New optional keys do not, but older servers refuse them.
- Logic across several calls does not fit. It waits for code extensions (phase 10).

## Alternatives

- **Generate tools from the store's schema.** The schema does not say what can be searched, what a field means or what
  is personal data (RESEARCH.md).
- **OpenAPI with extra keys.** Known, but far larger than needed, and it can describe much that would then have to be
  refused.
- **Templates or expressions in the manifest.** They would cover odd modules, and turn data into code.
