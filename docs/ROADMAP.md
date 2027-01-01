# Roadmap

## Principles

1. **Read before write.** Writes come late, opt-in, each approved by a person.
2. **One core, many hosts.** stdio, Node/Docker and Cloudflare Workers run the same tools.
3. **Every store is different.** A custom module is supported by an extension, not by a fork (ADR-0003).
4. **Small catalogue per project.** A project sees only the packs and extensions turned on for it.
5. **Typed operations only.** No tool takes a raw path, URL or GraphQL document (ADR-0004).
6. **Unverified until verified.** Platform facts not seen on a real instance are tagged *to-verify* in RESEARCH.md.

## Phases at a glance

| Phase | Theme | What you can do afterwards | Release |
|---|---|---|---|
| **0** | Foundations, spikes | Name held, repository seeded, API behaviour measured, extension format frozen | - |
| **1** | Core + stdio | `npx storeadmin-bridge`: read-only catalog, orders, stock and store tools for one or more stores | v0.1 |
| **2** | Declarative extensions | Describe a custom module's endpoints in a file and get tools; draft that file from the store's own schema | v0.2 |
| **3** | Team server | Node/Docker + SQLite: one workspace per project, packs and extensions on/off per workspace and per person, audit log | v0.3 |
| **4** | Cloudflare Worker | The same server on Workers + D1, extensions included | v0.4 |
| **5** | Identity + admin panel | Sign-in; install, configure and toggle extensions in the browser | v0.5 |
| **6** | OAuth 2.1 | claude.ai, mobile and IDE clients connect with OAuth | v0.6 |
| **7** | Tool breadth | Optional packs (inventory, promotions, content, B2B, returns), composite reports | v0.7 |
| **8** | Cloud Service (SaaS) | Connect Adobe Commerce as a Cloud Service stores. Built from the documentation, marked experimental until checked on a real tenant | v0.8, experimental |
| **9** | Opt-in writes | Order comments, shipments, stock, price and content changes: previewed, approved, audited; also from extensions | v0.9 |
| **10** | Code extensions, power features | TypeScript extensions for multi-call logic; cache, deep links, doctor, keychain, telemetry | v0.10 |
| **11** | Hardening + launch | Threat-model review, external review, docs site, support policy | v0.11, then **v1.0** |

```mermaid
flowchart LR
  P0[0 Foundations] --> P1[1 Core + stdio]
  P1 --> P2[2 Extensions]
  P2 --> P3[3 Team server]
  P3 --> P4[4 Worker]
  P3 --> P5[5 Identity + admin]
  P5 --> P6[6 OAuth]
  P1 --> P7[7 Tool breadth]
  P1 --> P8[8 SaaS]
  P5 --> P9[9 Writes]
  P6 --> P9
  P7 --> P10[10 Code extensions + power]
  P9 --> P10
  P10 --> P11[11 Hardening + 1.0]
```

**What differs from the other bridges.** Extensions come before the team server because they change the access model,
the storage schema and the tool registry; adding them later would mean migrating all three. Phases 3 to 6 are mostly a
port of `mirakl-bridge` (ADR-0001). Phases 7 and 8 depend only on phase 1 and can run in parallel.
Phase 8 blocks nothing: without a SaaS tenant it ships as experimental, or waits, and 1.0 does not depend on it.

**Every phase ends** with a review task and read-only checks against a real store.

## Task index

Phases 0 to 10 are released. Phase 11 ships as 0.11.0; 1.0.0 waits for the external security review (P11-02). Open from before: trying
real clients against a server on the internet (P6-03).

Every phase has task files.

### Phase 0: Foundations and spikes

| ID | Task | Priority | Depends on |
|---|---|---|---|
| P0-01 | [Owner decisions and name](tasks/phase-0/P0-01-owner-decisions-and-name.md) | high | - |
| P0-02 | [Seed the repository from mirakl-bridge](tasks/phase-0/P0-02-seed-the-repository.md) | high | P0-01 |
| P0-03 | [Release pipeline on bridge-release](tasks/phase-0/P0-03-release-pipeline.md) | high | P0-02 |
| P0-04 | [Spike: authentication and API behaviour](tasks/phase-0/P0-04-spike-api-behaviour.md) | high | P0-01 |
| P0-05 | [Spike: from store schema to extension draft](tasks/phase-0/P0-05-spike-schema-to-extension.md) | high | P0-04 |
| P0-06 | [Freeze the extension format and tool contract](tasks/phase-0/P0-06-freeze-extension-format.md) | high | P0-04, P0-05 |

### Phase 1: Core + stdio

| ID | Task | Priority | Depends on |
|---|---|---|---|
| P1-01 | [Connections and authentication](tasks/phase-1/P1-01-connections-and-authentication.md) | high | P0-02, P0-04 |
| P1-02 | [REST and GraphQL operations and client](tasks/phase-1/P1-02-operations-and-client.md) | high | P1-01 |
| P1-07 | [Store profile and available tools](tasks/phase-1/P1-07-store-profile.md) | high | P1-02 |
| P1-03 | [Pack registry](tasks/phase-1/P1-03-pack-registry.md) | high | P0-06, P1-07 |
| P1-04 | [Read tools of the default packs](tasks/phase-1/P1-04-read-tools.md) | high | P1-03 |
| P1-05 | [CLI, doctor and Claude Code plugin](tasks/phase-1/P1-05-cli-doctor-plugin.md) | medium | P1-04 |
| P1-06 | [Review, live check and release 0.1.0](tasks/phase-1/P1-06-first-release.md) | high | P0-03, P1-05 |

### Phase 2: Declarative extensions

| ID | Task | Priority | Depends on |
|---|---|---|---|
| P2-01 | [Manifest parser, validation and version digest](tasks/phase-2/P2-01-manifest-parser-and-digest.md) | high | P1-06 |
| P2-02 | [Extension runtime: REST GET and fixed GraphQL queries, field projection, envelope](tasks/phase-2/P2-02-extension-runtime.md) | high | P2-01 |
| P2-03 | [Requirement checks: does this store have the endpoints, and may the credential call them](tasks/phase-2/P2-03-requirement-checks.md) | high | P2-02 |
| P2-04 | [Local configuration: extensions on/off per connection](tasks/phase-2/P2-04-local-configuration.md) | high | P2-02 |
| P2-05 | [`extension init --from-store`: draft a manifest from the store's schema](tasks/phase-2/P2-05-extension-init.md) | high | P2-03 |
| P2-06 | [`extension check` and `extension test` with recorded, invented fixtures](tasks/phase-2/P2-06-extension-test.md) | medium | P2-02 |
| P2-07 | [Hostile-manifest and fuzz tests](tasks/phase-2/P2-07-hostile-manifests.md) | high | P2-02 |
| P2-08 | [Authoring guide and the three reference extensions: cron manager, blog, returns (RESEARCH.md)](tasks/phase-2/P2-08-authoring-guide.md) | medium | P2-05, P2-06 |
| P2-09 | [Review, live check with one real custom module, release](tasks/phase-2/P2-09-second-release.md) | high | all of the phase |

### Phase 3: Team server

| ID | Task | Priority | Depends on |
|---|---|---|---|
| P3-01 | [Port storage, secret sealing, device tokens and the HTTP app](tasks/phase-3/P3-01-port-the-team-server.md) | high | P2-09 |
| P3-02 | [Schema: installed extension versions, workspace extensions (pinned version, settings), grant extensions](tasks/phase-3/P3-02-extension-schema.md) | high | P3-01 |
| P3-03 | [Resolver: installed, then workspace, then grant](tasks/phase-3/P3-03-resolver.md) | high | P3-02 |
| P3-04 | [Store scope: limit a grant to websites or store views](tasks/phase-3/P3-04-store-limit.md) | high | P3-03 |
| P3-05 | [Admin API and CLI: install, inspect, enable, disable, update, roll back](tasks/phase-3/P3-05-admin-api-and-cli.md) | high | P3-03 |
| P3-06 | [Audit every extension change and tag each tool call with extension and version](tasks/phase-3/P3-06-audit.md) | high | P3-05 |
| P3-07 | [Shared upstream limits per credential](tasks/phase-3/P3-07-shared-limits.md) | high | P3-01 |
| P3-08 | [Isolation tests: one project never sees another's extensions, settings or data](tasks/phase-3/P3-08-isolation-tests.md) | high | P3-04, P3-05 |
| P3-09 | [Docker image and self-hosting guide](tasks/phase-3/P3-09-docker-and-guide.md) | medium | P3-05 |
| P3-10 | [Review, live check, release](tasks/phase-3/P3-10-third-release.md) | high | all of the phase |

### Phase 4: Cloudflare Worker

| ID | Task | Priority | Depends on |
|---|---|---|---|
| P4-01 | [Worker entry, D1 driver, migrations](tasks/phase-4/P4-01-worker-and-d1.md) | high | P3-10 |
| P4-02 | [Extensions from D1, with completed parses cached by digest](tasks/phase-4/P4-02-extensions-from-d1.md) | high | P4-01 |
| P4-03 | [Limits, budgets and CPU benchmark, extensions included](tasks/phase-4/P4-03-limits-and-cpu.md) | high | P4-02 |
| P4-04 | [Setup script, scheduled jobs, deployment guide](tasks/phase-4/P4-04-setup-jobs-guide.md) | medium | P4-01 |
| P4-05 | [Review, staging check, release](tasks/phase-4/P4-05-fourth-release.md) | high | all of the phase |

### Phase 5: Identity and admin panel

| ID | Task | Priority | Depends on |
|---|---|---|---|
| P5-01 | [Port sign-in, sessions, roles and the panel](tasks/phase-5/P5-01-sign-in-and-panel.md) | high | P3-10 |
| P5-02 | [Extension library: upload, review of the tools and paths it adds, version diff](tasks/phase-5/P5-02-extension-library.md) | high | P5-01 |
| P5-03 | [Workspace screen: pack and extension switches, settings, catalogue size](tasks/phase-5/P5-03-workspace-screen.md) | high | P5-02 |
| P5-04 | [Grant screen: which packs and extensions each person gets](tasks/phase-5/P5-04-grant-screen.md) | high | P5-03 |
| P5-05 | [Members bring their own integration token or admin login, with the one-time code asked in the browser](tasks/phase-5/P5-05-personal-store-logins.md) | high | P5-01 |
| P5-06 | [Browser tests, security review, docs, release](tasks/phase-5/P5-06-fifth-release.md) | high | all of the phase |

### Phase 6: OAuth 2.1

| ID | Task | Priority | Depends on |
|---|---|---|---|
| P6-01 | [Port the authorization server, metadata, registration and consent](tasks/phase-6/P6-01-authorization-server.md) | high | P5-06 |
| P6-02 | [Consent shows the packs and extensions being granted](tasks/phase-6/P6-02-consent-and-apps.md) | high | P6-01 |
| P6-03 | [Real-client matrix, review, release](tasks/phase-6/P6-03-sixth-release.md) | high | P6-02 |

### Phase 7: Tool breadth

| ID | Task | Priority | Depends on |
|---|---|---|---|
| P7-01 | [Pack `inventory`: sources, stocks, salable quantity (MSI)](tasks/phase-7/P7-01-pack-inventory.md) | high | P1-06 |
| P7-02 | [Pack `promotions`: cart price rules, coupons](tasks/phase-7/P7-02-pack-promotions.md) | high | P1-06 |
| P7-03 | [Pack `content`: CMS pages and blocks](tasks/phase-7/P7-03-pack-content.md) | medium | P1-06 |
| P7-04 | [Pack `customers`: off by default, personal data opt-in](tasks/phase-7/P7-04-pack-customers.md) | medium | P1-06 |
| P7-05 | [Pack `b2b`: companies, shared catalogs, quotes (Adobe Commerce)](tasks/phase-7/P7-05-pack-b2b.md) | medium | P1-06 |
| P7-06 | [Pack `returns` (Adobe Commerce)](tasks/phase-7/P7-06-pack-returns.md) | low | P1-06 |
| P7-07 | [Reports: catalogue quality, orders at risk, promotion conflicts, store view differences](tasks/phase-7/P7-07-reports.md) | high | P7-01, P7-02 |
| P7-08 | [Prompts, resources and LLM evals, with and without extensions on](tasks/phase-7/P7-08-prompts-resources-evals.md) | high | P7-07 |
| P7-09 | [Review, live check, release](tasks/phase-7/P7-09-seventh-release.md) | high | all of the phase |

### Phase 8: Cloud Service (SaaS)

| ID | Task | Priority | Depends on |
|---|---|---|---|
| P8-01 | [Research from Adobe's published SaaS API reference: which operations of each pack exist there](tasks/phase-8/P8-01-research-saas-api.md) | medium | P1-06 |
| P8-02 | [IMS server-to-server credentials, with completed tokens cached](tasks/phase-8/P8-02-ims-credentials.md) | medium | P8-01 |
| P8-03 | [URL shape, `Store` header, fake SaaS store for tests](tasks/phase-8/P8-03-address-header-fake-store.md) | medium | P8-02 |
| P8-04 | [Packs and extensions declare the platforms they support; others are not offered](tasks/phase-8/P8-04-platforms.md) | medium | P8-01 |
| P8-05 | [Release marked experimental](tasks/phase-8/P8-05-experimental-release.md) | medium | P8-02, P8-03, P8-04, P8-07 |
| P8-06 | [Verification on a real tenant (blocked until there is access)](tasks/phase-8/P8-06-real-tenant.md) | medium | P8-05 |
| P8-07 | [Members sign in with their Adobe ID](tasks/phase-8/P8-07-adobe-id-sign-in.md) | medium | P8-02, P8-03 |

### Phase 9: Opt-in writes

| ID | Task | Priority | Depends on |
|---|---|---|---|
| P9-01 | [ADR: which writes exist, and port of the write pipeline](tasks/phase-9/P9-01-write-pipeline.md) | high | P6-03 |
| P9-02 | [Wave 1: order comments, shipments and tracking](tasks/phase-9/P9-02-order-writes.md) | high | P9-01 |
| P9-03 | [Wave 2: one product's stock, price, status or content in one store view](tasks/phase-9/P9-03-catalog-writes.md) | high | P9-01 |
| P9-04 | [Wave 3: coupons, CMS blocks and pages](tasks/phase-9/P9-04-coupons-and-content.md) | medium | P9-01 |
| P9-05 | [Writes declared by extensions, through the same pipeline and a separate switch](tasks/phase-9/P9-05-extension-writes.md) | high | P9-01 |
| P9-06 | [Verification on a writable instance, threat model, release](tasks/phase-9/P9-06-ninth-release.md) | high | all of the phase |

### Phase 10: Code extensions and power features

| ID | Task | Priority | Depends on |
|---|---|---|---|
| P10-01 | [Extension SDK: a TypeScript package exporting tools](tasks/phase-10/P10-01-extension-sdk.md) | high | P9-06 |
| P10-02 | [Loading: listed at start-up on Node, compiled in on Workers](tasks/phase-10/P10-02-loading-code-extensions.md) | high | P10-01 |
| P10-03 | [Query cache, Admin deep links](tasks/phase-10/P10-03-cache-and-admin-links.md) | medium | P7-09 |
| P10-04 | [Full doctor, keychain, config import/export with extensions](tasks/phase-10/P10-04-doctor-keychain-configuration.md) | medium | P3-10 |
| P10-05 | [Telemetry, quotas, long-running tasks](tasks/phase-10/P10-05-telemetry-quotas-tasks.md) | low | P3-10 |
| P10-06 | [Review, release](tasks/phase-10/P10-06-tenth-release.md) | high | all of the phase |

### Phase 11: Hardening and launch

| ID | Task | Priority | Depends on |
|---|---|---|---|
| P11-01 | [Threat-model final review, with extensions as their own section](tasks/phase-11/P11-01-threat-model-review.md) | high | P10-06 |
| P11-02 | [External security review](tasks/phase-11/P11-02-external-review.md) | high | P11-01 |
| P11-03 | [Docs site, support and deprecation policy, extension format compatibility promise](tasks/phase-11/P11-03-site-and-policy.md) | medium | P10-06 |
| P11-04 | [Launch checklist, 0.11.0 and 1.0.0](tasks/phase-11/P11-04-launch.md) | high | P11-02, P11-03 |

## Non-goals

- Running arbitrary paths, GraphQL documents or SQL.
- Reading the server's files, logs, cron or indexers. If a module in the store exposes them over REST, an extension
  can use it (cron through a cron manager module, for example).
- Generating Magento code, or driving Commerce Cloud environments.
- Live Search rules and facets (`livesearch-bridge`), marketplace operations (`mirakl-bridge`).
- A shopper-facing assistant (cart and checkout).
- A public extension marketplace.
