// SPDX-License-Identifier: Apache-2.0
// An extension over an invented store, called as a client would.

import { createBudget, DEFAULT_LIMITS, type ToolContext } from '../../src/context.ts';
import { toToolErrorResult } from '../../src/errors.ts';
import {
  builtInRegistry,
  type Connection,
  type Extension,
  extensionPack,
  type Limits,
  type Pack,
  parseExtension,
  type StoreProfile,
  Toolset,
  TtlCache,
} from '../../src/index.ts';
import { envelopeRenderer } from '../../src/output/envelope.ts';
import { type FakeRequest, fakeStore, type Handler } from './fake-store.ts';
import { testContext } from './index.ts';

type Row = Record<string, unknown>;

export const CLAIMS = `
apiVersion: storeadmin-bridge/v1
id: acme-warranty
version: 1.0.0
title: Warranty claims for Acme (unofficial)
requires: { modules: [Acme_Warranty] }
operations:
  claims:
    rest: GET /V1/acme/claims
    search: { status: [eq, in], store_id: [in], created_at: [gteq, lteq], sku: [like], email: [eq] }
    sort: [created_at]
  claim:
    rest: GET /V1/acme/claims/{id}
    params: { id: { type: integer, argument: claim_id }, lang: { type: string, in: query, optional: true } }
  statuses: { rest: GET /V1/acme/statuses, search: {} }
  jobs: { rest: GET /V1/acme/jobs, answer: { rows: list } }
  tags: { rest: GET /V1/acme/tags }
  notes:
    graphql: 'query ($store: Int) { acmeNotes(storeId: $store) { items { id body } } }'
    params: { store: { use: store_view } }
    answer: { rows: data.acmeNotes.items }
lookups:
  status: { operation: statuses, key: id, label: label }
tools:
  search_claims:
    title: Search claims
    description: Finds warranty claims by status, product or date. For one claim use get_claim. Paged.
    operation: claims
    fields: [id, status, store_id, email, owner.name]
    personalData: [email, owner.name]
    storeScope: { filter: store_id }
  get_claim:
    title: Get a claim
    description: Shows one warranty claim by its id. Not paged.
    operation: claim
    fields: [id, status, store_id, text, extra, parts.sku]
    storeScope: { check: store_id }
  list_jobs:
    title: List jobs
    description: Lists every job of the warranty module, for tests.
    operation: jobs
    fields: [id]
    storeScope: hidden
  list_tags:
    title: List tags
    description: Lists the tags of the warranty module, for tests.
    operation: tags
    fields: [id]
    storeScope: global
  list_notes:
    title: List notes
    description: Lists the warranty notes of a store view. Not paged.
    operation: notes
    fields: [id, body]
    storeScope: { param: store }
`;

export interface ExtensionResult {
  readonly isError: boolean;
  readonly text: string;
  readonly structured: Row;
  readonly requests: readonly FakeRequest[];
}

export interface ConnectedExtension {
  readonly extension: Extension;
  readonly pack: Pack;
  readonly toolset: Toolset;
  readonly requests: readonly FakeRequest[];
  call(name: string, args?: Row): Promise<ExtensionResult>;
}

export async function connectExtension(
  options: {
    manifest?: string;
    answer?: Handler;
    connection?: Partial<Connection>;
    profile?: Partial<StoreProfile>;
    limits?: Partial<Limits>;
    on?: boolean;
  } = {},
): Promise<ConnectedExtension> {
  const { extension, errors } = await parseExtension(options.manifest ?? CLAIMS);
  if (extension === undefined) throw new Error(errors.join('; '));
  const { id } = extension.manifest;
  const { session, requests } = fakeStore(options.answer, {
    ...(options.on === false ? {} : { extensions: [id] }),
    ...options.connection,
  });
  const stores = { connections: [session.connection], defaultName: 'fake', session: () => session };
  const pack = extensionPack(extension);
  const registry = builtInRegistry().registerPack(pack);
  const profiles = {
    get: () => options.profile as StoreProfile | undefined,
    touch: () => undefined,
    routeMissing: () => undefined,
  };
  const toolset = new Toolset({
    registry,
    stores,
    maxCost: 20,
    available: pack.extension === undefined ? [] : [pack.extension],
    profiles: profiles as never,
  });
  const base = testContext();
  const labels = new TtlCache<ReadonlyMap<string, string>>({ max: 10, ttlMs: 60_000, clock: base.clock });
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  return {
    extension,
    pack,
    toolset,
    requests,
    async call(name: string, args: Row = {}): Promise<ExtensionResult> {
      const tool = pack.tools.find((t) => t.name === name);
      if (tool === undefined) throw new Error(`no tool ${name}`);
      const before = requests.length;
      const ctx: ToolContext = {
        ...base,
        stores,
        toolset,
        labels,
        limits,
        budget: createBudget(limits.callBudget),
      };
      try {
        const out = await tool.handler(tool.inputSchema.parse(args) as never, ctx);
        const structured = (out.structured ?? {}) as Row;
        return { isError: false, text: out.text, structured, requests: requests.slice(before) };
      } catch (error) {
        const r = toToolErrorResult(error, ctx.requestId, {
          renderUntrusted: envelopeRenderer('0123456789abcdef'),
        });
        const text = (r.content[0] as { text: string }).text;
        return { isError: true, text, structured: {}, requests: requests.slice(before) };
      }
    },
  };
}
