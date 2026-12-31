// SPDX-License-Identifier: Apache-2.0
// Calls one tool that changes something, from the source, on a local store. Without --approve the question is shown and
// answered with no: nothing is sent.
// node dev/local-store/write.ts [commerce] <tool> '<json arguments>' [--approve]

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import {
  BUILT_IN_PACKS,
  buildMcpServer,
  builtInRegistry,
  createBudget,
  createStores,
  DEFAULT_LIMITS,
  MemoryWriteApprovals,
  outboundFetch,
  Secret,
  silentLogger,
  systemClock,
  webCryptoRandom,
} from '../../packages/core/src/index.ts';
import { base, need } from './client.ts';

// These scripts change things: never anywhere but on this computer.
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(base).hostname))
  throw new Error('Only a store on this computer can be changed.');

export interface Outcome {
  readonly text: string;
  readonly isError: boolean;
  readonly structured: Record<string, unknown>;
  /** What the person was asked, when it came that far. */
  readonly asked: string | undefined;
}

export async function writer(approve: boolean): Promise<(tool: string, args: object) => Promise<Outcome>> {
  const connection = {
    name: 'local',
    url: base,
    platform: 'self-managed' as const,
    customerData: false,
    writes: {},
    packs: BUILT_IN_PACKS.map((p) => p.id),
    credential: {
      kind: 'oauth' as const,
      consumerKey: new Secret(need('LOCAL_CONSUMER_KEY')),
      consumerSecret: new Secret(need('LOCAL_CONSUMER_SECRET')),
      accessToken: new Secret(need('LOCAL_ACCESS_TOKEN')),
      accessTokenSecret: new Secret(need('LOCAL_ACCESS_TOKEN_SECRET')),
    },
  };
  const stores = createStores([connection], connection.name, { fetch: outboundFetch, loginHint: () => '' });
  const writes = new MemoryWriteApprovals({
    clock: systemClock,
    random: webCryptoRandom,
    logger: silentLogger,
    dailyLimit: 1000,
  });
  const handler = createMcpHandler(() =>
    buildMcpServer({
      tools: builtInRegistry().list(),
      contextFor: () => ({
        requestId: '0123456789abcdef',
        clock: systemClock,
        random: webCryptoRandom,
        logger: silentLogger,
        budget: createBudget(DEFAULT_LIMITS.callBudget),
        limits: DEFAULT_LIMITS,
        stores,
        writes,
        grantedTools: [],
      }),
    }),
  );
  let asked: string | undefined;
  const client = new Client(
    { name: 'local-store', version: '0.0.0' },
    { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: 'auto' } },
  );
  client.setRequestHandler('elicitation/create', async (request) => {
    const params = request.params as { message: string; requestedSchema: { properties: object } };
    asked = params.message;
    if (!approve) return { action: 'decline' };
    const boxes = Object.keys(params.requestedSchema.properties).map((k) => [k, true]);
    return { action: 'accept', content: Object.fromEntries(boxes) };
  });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://127.0.0.1/mcp'), {
      fetch: (input, init) =>
        handler.fetch(new Request(input instanceof Request ? input : String(input), init)),
    }),
  );
  return async (tool, args) => {
    asked = undefined;
    const r = (await client.callTool({ name: tool, arguments: { ...args } })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
    };
    return {
      text: r.content.map((c) => c.text).join('\n'),
      isError: r.isError === true,
      structured: r.structuredContent ?? {},
      asked,
    };
  };
}

if (import.meta.main) {
  const words = process.argv.slice(2).filter((a) => a !== 'commerce' && !a.startsWith('--'));
  const call = await writer(process.argv.includes('--approve'));
  const out = await call(words[0] ?? '', JSON.parse(words[1] ?? '{}') as object);
  if (out.asked !== undefined) console.log(`--- asked ---\n${out.asked}\n--- answer ---`);
  console.log(out.text);
}
