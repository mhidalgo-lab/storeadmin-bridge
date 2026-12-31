# ADR-0015: Extensions at run time and in the local configuration

- Status: accepted (2026-12-29)
- Date: 2026-12-29

## Context

ADR-0014 froze the manifest format and left requirements to the server. This is how the server meets them, and what running
real manifests changed.

## Decision

**Loading**

- `extensions` in the file of `SAB_CONFIG`, or `SAB_EXTENSIONS`, names extensions. In the file each connection then names the
  ids it wants; the single connection of the environment gets all of them.
- The three reference extensions come with the npm package and are off. `whoami` and `doctor` suggest one when the store has
  its module.
- A digest after the name (`acme.yaml#sha256:...`) is **optional** locally, where the file belongs to the person who runs the
  server. The team server (phase 3) pins every version.
- The digest covers the data of the manifest as written, with sorted keys. Comments and layout do not change it.
- An extension that cannot be used stops the start. A tool list over 60,000 characters does too.
- YAML anchors, aliases, tags, repeated keys and second documents are refused.

**Running**

- The tools are ordinary ones: same registry, client, budget and envelope. The declared cost counts the lookups and the
  search for the id of a store view.
- Only plain values of declared fields are shown. An object inside a field is left out, with a note, because nobody reviewed
  its contents.
- What may not be shown may not be searched by: arguments about customer data are refused where it is off.
- With `storeScope: { filter }` each row is checked too. A module that ignores the filter gives an error, not the rows of
  another store.
- Labels are kept for ten minutes in a cache of the host. A lookup that fails costs the labels, not the answer.

**What a store can run**

- REST: its paths decide (ADR-0013). GraphQL: a store does not list its queries, so when `requires` names modules and the
  store has none of them, the tool is not offered.
- The list of modules is complete whatever the permissions, so it tells "not installed" from "no permission".

**Changes to the format**, before any release that loads it

- A list with `answer.rows` gets `limit` and `cursor`; the server pages it.
- `keyed: true` without `rows`: the answer is such an object, or a list of them (one for each group), and all are read.
- Refused: arguments called `connection` or `store_view`; control characters in texts, and line breaks except in
  descriptions; fields that would be shown under one name; labels that look like a secret or a person.
- Refused after the security audit, because a reviewer could miss them: GraphQL aliases, `answer.error` on a field that is not
  named like a failure, and control characters in a query.
- `personalData` may also name search fields and parameters that are not shown.
- `extension check` prints everything the model reads and every label, with control characters written out.

ADR-0013 said that `whoami` would list modules that have endpoints and no extension. The profile has no link between a path
and its module, so `extension init` lists them instead, from the full schema.

**Writes** (added 2026-12-31, ADR-0014 "Writes")

- A tool that writes is an ordinary write tool of ADR-0023. It is offered only where the connection allows writes and names
  the extension. The reading tools of the same extension work whether or not it does, and `whoami` says which extensions
  could write and may not.
- What customer data hides is not asked for, and the preview says that it is hidden. What the caller sends is always shown.
  A change to a hidden value between the two looks at the store does not ask the person again, because it is not part of
  what they were shown.
- A value of the answer of a write is never shown.
- `extension check` never sends a write: it looks for the endpoint in the list of the store. `extension test` runs a write
  through the whole pipeline with invented answers, and the case plays the person.

## Consequences

- An unpinned file that changes is loaded as it is at the next start. The documentation says to pin what others can change.
- Fixes to a bundled extension need a release of the package.

## Alternatives

- **Pins required locally.** Safest, but every edit while writing one would need a new digest.
- **Skipping a broken extension.** The rest would work, but nobody would notice what is missing.
