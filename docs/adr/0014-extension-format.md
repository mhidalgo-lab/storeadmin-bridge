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
- Only `GET` in REST. Writes were added later ("Writes" below).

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
| Changes data | `GET` and a single GraphQL `query`, except declared writes (below) | Format |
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

## Writes (added 2026-12-31)

ADR-0023 lets an extension declare a write. All of it is new, optional keys of `storeadmin-bridge/v1`: the digest of a
manifest without them is the same, and an older server refuses one that uses them.

- An operation may be `POST` or `PUT`, under the same path rules. It has a `body`: 1 to 20 keys by dotted path, each a
  constant or an argument typed `string`, `integer`, `number`, `boolean` or `enum`. No templates, expressions, free
  objects, lists or nulls, so a reviewer reads every key that can be sent. A key cannot be inside another, look like a
  secret, or be a name that every object has. Its parameters are all in the path; it has no search, sort or query.
- A tool that uses one has `write`:
  - `scope`, required: `all`, or `store_view`, and then the call must name it. A request never takes the default view of a
    connection. Its `storeScope` must be `hidden`.
  - `before`: the operation that reads one record. Its arguments are arguments of the tool, by name. The tool's `fields`
    and `personalData` are those of this read. They are shown before the change and read again after it.
  - `compare`: which body key changes which of those fields.
  - `confirm`: boxes of their own. With `when`, only if that boolean argument is true. It cannot be one that may be left
    out, because then the store would decide without a box.
  - `irreversible`: the tool is destructive and has a box that says so.
- Without `before` the operation must be a `POST`. That is as far as the format can check that it only creates something;
  the preview and `extension check` say that no present state is shown.
- Lookups do not apply to a tool that writes.

Refined from ADR-0023: `write.scope` is a key of its own instead of a value of `storeScope`, and the fields read before are
the tool's `fields`, so that personal data and secret names are checked in one place for both kinds of tool.

| Threat | Control | Where |
|---|---|---|
| Sends more than was reviewed | The body is built from the declared keys only and checked against a strict schema | Format, server |
| Changes data unnoticed | A person approves each attempt; writes are a switch apart from reading, off by default | Server |
| Writes where the reviewer did not expect | `write.scope` is required and is in the address and the preview | Format, server |
| A `before` that shows another record than is changed | Cannot be detected: both paths are shown to who installs it | Person |
| A write the module answers with 200 and refuses | `answer.error` of the write operation | Server |
