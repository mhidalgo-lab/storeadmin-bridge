# ADR-0003: Packs and extensions, switched per project

- Status: accepted (2026-12-29)
- Date: 2026-12-29

## Context

Every Magento store has its own modules and endpoints. One team server connects many projects, and a tool written for
one must not appear in another. On Cloudflare Workers the server cannot install npm packages while running, so
extensions made only of code would not work there without a rebuild.

## Decision

Three kinds, one switch model:

| Kind | What it is | Who adds it | Works on | Phase |
|---|---|---|---|---|
| **Pack** | Built-in group of tools: `catalog`, `orders`, `inventory`, `b2b`... | Us, in a release | Everywhere | 1 |
| **Declarative extension** | A YAML manifest: endpoints, fixed GraphQL queries, the tools over them. Data, never code | The server owner, at any time, without a redeploy | Everywhere | 2 |
| **Code extension** | A TypeScript package using our SDK, for logic across several calls | The operator, at deployment | Node: listed at start-up. Workers: compiled in | 10 |

A manifest covers "call this endpoint, show these fields". The module must expose REST or GraphQL: many do not
(RESEARCH.md), and those need a small endpoint module in the store first.

### Switches

A tool is offered only if every level allows it:

1. **Installed** on the server, by an owner. Installing turns it on nowhere.
2. **Enabled on the workspace** (the project), with a pinned version and that project's settings.
3. **Granted** to the person.
4. **Allowed by the store**: the integration's own permissions remain the last word.

A tool that is off is not registered, so it is neither listed nor callable and costs no context. A change applies to
the next request; a connected client may need to reload its tool list. With stdio the same switches live per connection
in the configuration file.

### Manifest (sketch, frozen in P0-06)

```yaml
apiVersion: storeadmin-bridge/v1
id: acme-warranty
version: 1.2.0
title: Warranty claims
requires:
  operations: [list_claims]          # checked against the store when enabled
settings:
  default_status: { type: string, default: open }
operations:
  list_claims:
    rest: GET /V1/acme/warranty/claims
    search: { status: [eq, in], order_increment_id: [eq], created_at: [from, to] }
tools:
  search_claims:                     # served as acme_warranty_search_claims
    description: Finds warranty claims by status, order number or date.
    operation: list_claims
    fields: [claim_id, order_increment_id, status, created_at, customer_email]
    personalData: [customer_email]   # hidden unless the project allows it
    storeScope: hidden               # not offered to people limited to some stores
```

### Rules

- Paths are fixed templates on the project's own store. No other host, and no headers or credentials in a manifest.
- Token, two-factor and integration endpoints are refused.
- GET and GraphQL queries only until phase 9. Writes then use the same approval pipeline and a separate switch.
- Tool names carry the extension id, so an extension cannot replace a built-in tool or another extension's.
- The same lints as built-in tools: description, declared cost, no secret-like arguments. The description is text the
  model trusts, so only an owner installs, after seeing the tools, paths and descriptions it adds.
- Versions are immutable and identified by a digest. An update is a new version; each project moves to it, or back,
  on its own.
- Answers use the same untrusted-data envelope, size caps and budgets.
- An endpoint missing from the store makes that tool unavailable with a reason; it does not break the rest.
- The panel shows how much a project's tool list grows, and refuses to go over the budget.

### Writing one

`storeadmin-bridge extension init --from-store` reads the store's schema, lets the author pick a module's endpoints and
writes a draft. A person still writes the descriptions, picks the fields and marks personal data.

### Third-party modules

- A manifest contains only endpoint paths, field names and our own descriptions. It never copies a vendor's code or
  documentation, for paid modules in particular.
- Reference extensions for public open source modules live in this repository. Those for paid or client-only modules
  stay in a private place and are installed on the server that needs them.
- Extension titles say "for <module>" and that they are unofficial.

## Consequences

- Extensions shape storage, resolver and registry, so they come before the team server.
- The manifest becomes a public contract, versioned through `apiVersion`.
- A code extension runs with the server's full rights, on every project's data. It is not sandboxed, and the docs must
  say so. This is why manifests are the default.

## Alternatives

- **Code only.** Flexible, but needs a redeploy on Workers and full trust for every small endpoint.
- **A generic "call any endpoint" tool.** No setup, but it skips field selection, personal-data rules and approvals.
- **A server per project.** Isolated, but loses the shared access model and multiplies operations.
