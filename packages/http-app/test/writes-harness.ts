// SPDX-License-Identifier: Apache-2.0
// Changes on the team server under test: an invented write tool, put into the pack `orders` of the registries of one test
// app, the thing in the store that it changes, a person who may propose changes, and a client that can be asked.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { hashToken } from '@storeadmin-bridge/auth';
import {
  BUILT_IN_PACKS,
  defineOperation,
  defineStoreWriteTool,
  defineWriteOperation,
  ToolRegistry,
} from '@storeadmin-bridge/core';
import { z } from 'zod';
import type { Handler } from '../../core/test/harness/fake-store.ts';
import type { AppServices } from '../src/index.ts';
import { type Person, PUBLIC_URL, type TestApp } from './helpers.ts';

const readThing = defineOperation('get-thing', {
  rest: 'GET /V1/things/{id}',
  params: { id: { type: 'integer' } },
});
const setThing = defineWriteOperation({
  id: 'set-thing',
  write: 'PUT /V1/things/{id}',
  params: { id: { type: 'integer' } },
  body: z.strictObject({ thing: z.strictObject({ label: z.string() }) }),
});
const setLabel = defineStoreWriteTool({
  name: 'set_label',
  title: 'Set a label',
  description: 'Set the label of a thing.',
  pack: 'orders',
  storeScope: 'hidden',
  planCost: 1,
  needs: [readThing, setThing],
  input: { id: z.number().int(), label: z.string().max(30_000), loud: z.boolean().optional() },
  async plan({ id, label, loud }, call) {
    const r = await call.run(readThing, { params: { id }, fields: ['label'] });
    return {
      operation: setThing,
      params: { id },
      body: { thing: { label } },
      scope: 'all',
      summary: `Change the label of thing ${id}`,
      changes: [
        { label: 'Label', before: r.kind === 'record' ? String(r.record['label']) : '', after: label },
      ],
      ...(loud === true ? { confirmations: [{ key: 'loud', title: 'It is loud' }] } : {}),
      targets: [String(id)],
    };
  },
});

export const TOOL = 'set_label';
export const ARGS = { id: 7, label: 'new label' };
export const WRITES = { experimental: false } as const;

export function writeRegistries(): AppServices['registries'] {
  const registry = new ToolRegistry();
  for (const pack of BUILT_IN_PACKS)
    registry.registerPack(pack.id === 'orders' ? { ...pack, tools: [...pack.tools, setLabel] } : pack);
  return { for: async () => registry, compose: async () => ({ registry, leftOut: new Map() }) };
}

/** The store with one thing. */
export function thingStore(): { handler: Handler; thing: { label: string } } {
  const thing = { label: 'old label' };
  const handler: Handler = (r) => {
    if (!r.path.endsWith('/V1/things/7')) return undefined;
    if (r.method !== 'GET') thing.label = (r.body as { thing: { label: string } }).thing.label;
    return [200, thing];
  };
  return { handler, thing };
}

/** A person on a workspace that allows changes, with the grant and a token that do too. */
export async function writer(
  t: TestApp,
  o: {
    slug?: string;
    approval?: 'panel' | 'client';
    workspace?: boolean;
    grant?: boolean;
    token?: boolean;
    userId?: string;
  } = {},
): Promise<Person> {
  const workspace = await t.addWorkspace(o.slug ?? 'harbor', {
    writes: o.workspace ?? true,
    writeApproval: o.approval ?? 'panel',
  });
  const userId = o.userId ?? (await t.addUser());
  const grant = await t.addGrant(workspace.id, userId, { writes: o.grant ?? true });
  return { userId, workspace, grant, ...(await writeToken(t, userId, workspace.id, o.token ?? true)) };
}

let made = 0;
export async function writeToken(
  t: TestApp,
  userId: string,
  workspaceId: string,
  writes = true,
): Promise<{ token: string; tokenId: string }> {
  const { token, tokenId } = await t.addToken(userId, workspaceId);
  if (!writes) return { token, tokenId };
  // `addToken` makes tokens as they were before changes existed: this one takes its place.
  made += 1;
  const next = `${token.slice(0, -4)}${String(made).padStart(4, 'a')}`;
  const record = await t.storage.tokens.create(
    {
      kind: 'device',
      userId,
      workspaceId,
      name: `laptop-${made}`,
      hash: await hashToken(next),
      writes: true,
      expiresAt: t.deps.clock.now() + 86_400_000,
    },
    t.deps.clock.now(),
  );
  return { token: next, tokenId: record.id };
}

export interface Called {
  readonly isError: boolean;
  readonly text: string;
  readonly structured: Record<string, unknown>;
}

/** A client of the token. With `elicitation`, one that can be asked, and answers with every box ticked. */
export async function writeClient(
  t: TestApp,
  slug: string,
  token: string,
  o: { elicitation?: boolean; asked?: unknown[] } = {},
): Promise<{ call(args: Record<string, unknown>): Promise<Called>; tools(): Promise<string[]> }> {
  const client = new Client(
    { name: 'test', version: '0.0.0' },
    o.elicitation === true
      ? { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: 'auto' as const } }
      : {},
  );
  if (o.elicitation === true)
    client.setRequestHandler('elicitation/create', async (request) => {
      o.asked?.push(request.params);
      const asked = request.params as unknown as { requestedSchema: { properties: object } };
      return {
        action: 'accept',
        content: Object.fromEntries(Object.keys(asked.requestedSchema.properties).map((k) => [k, true])),
      } as never;
    });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/w/${slug}/mcp`), {
      fetch: async (url, init) => t.app.request(String(url), init),
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return {
    async call(args) {
      const r = (await client.callTool({ name: TOOL, arguments: args })) as {
        isError?: boolean;
        content: Array<{ text?: string }>;
        structuredContent?: Record<string, unknown>;
      };
      return {
        isError: r.isError === true,
        text: r.content.map((c) => c.text ?? '').join('\n'),
        structured: r.structuredContent ?? {},
      };
    },
    tools: async () => (await client.listTools()).tools.map((x) => x.name),
  };
}

/** What the store was asked to change. */
export const writesSent = (t: TestApp) => t.requests.filter((r) => r.method === 'PUT');
