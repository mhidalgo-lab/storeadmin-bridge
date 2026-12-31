// SPDX-License-Identifier: Apache-2.0
// Calls one tool from the source against a local store, with every pack on and customer data hidden:
// node dev/local-store/try.ts [commerce] <tool> '<json arguments>' [--customer-data] [--website=<code>]

import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import {
  BUILT_IN_PACKS,
  buildMcpServer,
  builtInRegistry,
  createBudget,
  DEFAULT_LIMITS,
  outboundFetch,
  Secret,
  StoreSession,
  silentLogger,
  systemClock,
  type ToolContext,
  webCryptoRandom,
} from '../../packages/core/src/index.ts';
import { base, need } from './client.ts';

const words = process.argv.slice(2).filter((a) => a !== 'commerce' && !a.startsWith('--'));
const website = process.argv.find((a) => a.startsWith('--website='))?.slice(10);
const session = new StoreSession({
  connection: {
    name: 'local',
    url: base,
    platform: 'self-managed',
    customerData: process.argv.includes('--customer-data'),
    packs: BUILT_IN_PACKS.map((p) => p.id),
    credential: {
      kind: 'oauth',
      consumerKey: new Secret(need('LOCAL_CONSUMER_KEY')),
      consumerSecret: new Secret(need('LOCAL_CONSUMER_SECRET')),
      accessToken: new Secret(need('LOCAL_ACCESS_TOKEN')),
      accessTokenSecret: new Secret(need('LOCAL_ACCESS_TOKEN_SECRET')),
    },
    ...(website === undefined ? {} : { storeLimit: { websites: [website], storeViews: [] } }),
  },
  fetch: outboundFetch,
  loginHint: '',
});
let budget = createBudget(DEFAULT_LIMITS.callBudget);
const server = buildMcpServer({
  tools: builtInRegistry().list(),
  contextFor: (): ToolContext => {
    budget = createBudget(DEFAULT_LIMITS.callBudget);
    return {
      requestId: '0123456789abcdef',
      clock: systemClock,
      random: webCryptoRandom,
      logger: silentLogger,
      budget,
      limits: DEFAULT_LIMITS,
      stores: { connections: [session.connection], defaultName: 'local', session: () => session },
      grantedTools: [],
    };
  },
});
const client = new Client({ name: 'try', version: '0.0.0' });
const [a, b] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(a), client.connect(b)]);
const started = Date.now();
const r = (await client.callTool({
  name: words[0] ?? 'whoami',
  arguments: JSON.parse(words[1] ?? '{}'),
})) as {
  content: Array<{ text: string }>;
};
console.log(r.content[0]?.text);
console.log(`(${budget.used} requests, ${Date.now() - started} ms)`);
await client.close();
