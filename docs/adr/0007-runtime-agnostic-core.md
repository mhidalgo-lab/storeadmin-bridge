# ADR-0007: Runtime-agnostic core, Hono for HTTP hosts

- Status: accepted (inherited from mirakl-bridge, ADR-0004)
- Date: 2026-12-29

## Context

The same tools must run in stdio (Node), a self-hosted server (Node/Docker) and a Cloudflare Worker.

## Decision

`packages/core` uses web-standard APIs only (fetch, URL, Web Crypto, TextEncoder); no `node:*`, `process`,
`Buffer` or `require` (`scripts/check-runtime-imports.ts`). Hosts inject fetch, clock, random, logger and
storage. The HTTP hosts (phases 3 and 6) share one Hono app in `packages/http-app`.

## Consequences

Node-only conveniences (file system, `node:sqlite`) live in `apps/` or host packages.
